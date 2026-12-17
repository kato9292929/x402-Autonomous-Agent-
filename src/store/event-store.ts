/**
 * Autonomous Trading's records (src/trading/agent.ts), read for
 * aa.x402jp.com. The agent appends each run to the Upstash list `event_runs`
 * and each review (P&L an hour after a swap) to `event_reviews`; this server
 * only reads them. Kept apart from the 06:00 purchase's records.
 */
import { upstashCommand, upstashConfigured } from "./upstash-rest";

/** As written by src/trading/agent.ts (EventRun); only the fields read here are typed. */
export interface EventRunRecord {
  id: string;
  at: string;
  day: string;
  dryRun: boolean;
  trigger: { source: string; manual: boolean; pool: string; tx: string; usd: number; direction: 1 | -1 };
  research: {
    considered: number;
    bought: Array<{ key: string; host: string; path: string; method: string; verdict: string; reason: string; quotedUsd: number | null; amountUsd: number | null; tx: string | null; network: string | null; usedByLlm?: boolean; unusedStreak?: number; unusedWhy?: string | null }>;
    spentUsd: number;
    pendingUsd: number;
  };
  decision: {
    action: "buy" | "sell" | "hold";
    reason: string;
    sizeUsd: number;
    usedData?: string[];
    unusedData?: Array<{ key: string; why: string }>;
    market: { priceUsd: number | null };
    /** Claude's call (full input kept by the agent, GET /admin/runs/:id/llm). */
    llm?: { modelRequested: string; modelServed: string | null; fallback: boolean; effort: string; stopReason: string | null; output: string | null; usage: { inputTokens: number; outputTokens: number } | null; error: string | null; inputChars: number; inputSha256: string } | null;
  };
  plan: { side: "buy" | "sell"; usd: number; proposedUsd: number; refused: string | null; forced: boolean } | null;
  /** The wallet of this P&L (x402 and swaps are the same address since 2026-12-05). */
  wallets?: { x402: string | null; swap: string | null };
  swap: {
    side: "buy" | "sell";
    usd: number;
    dryRun: boolean;
    amountIn: string;
    approval?: { needed: boolean; sent: boolean; gasEth?: number | null } | null;
    quote?: { amountOut?: string; route?: string | null; gasFeeUsd?: number | null } | null;
    circle?: { txHash?: string | null; state: string } | null;
    receipt?: { ok: boolean; gasEth: number; amountIn: string; amountOut: string } | null;
    fillPriceUsd?: number | null;
    error?: string;
  } | null;
  notes: string[];
  errors: string[];
}

export interface EventReview {
  runId: string;
  at: string;
  dryRun: boolean;
  side: "buy" | "sell";
  priceNow: number;
  usdIn: number;
  pnlUsd: number | null;
}

/** WETH in USD from a v3 USDC/WETH pool's slot0 on Base (token0 WETH, token1 USDC). */
export async function poolPriceUsd(rpc: string, pool: string): Promise<number | null> {
  try {
    const r = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: pool, data: "0x3850c7bd" }, "latest"] }) });
    const j = (await r.json()) as { result?: string };
    if (!j.result || j.result.length < 66) return null;
    const q = Number(BigInt("0x" + j.result.slice(2, 66))) / 2 ** 96;
    return q * q * 1e12;
  } catch {
    return null;
  }
}

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_WETH = "0x4200000000000000000000000000000000000006";

async function rpcCall(rpc: string, method: string, params: unknown[]): Promise<string | null> {
  try {
    const r = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return ((await r.json()) as { result?: string }).result ?? null;
  } catch {
    return null;
  }
}

/** USDC, WETH and ETH held by a wallet on Base. */
export async function walletHoldings(rpc: string, addr: string): Promise<{ usdc: number | null; weth: number | null; eth: number | null }> {
  const data = "0x70a08231" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const [u, w, e] = await Promise.all([
    rpcCall(rpc, "eth_call", [{ to: BASE_USDC, data }, "latest"]),
    rpcCall(rpc, "eth_call", [{ to: BASE_WETH, data }, "latest"]),
    rpcCall(rpc, "eth_getBalance", [addr, "latest"]),
  ]);
  const num = (h: string | null, d: number) => (h && h !== "0x" ? Number(BigInt(h)) / 10 ** d : null);
  return { usdc: num(u, 6), weth: num(w, 18), eth: num(e, 18) };
}

const parse = <T>(xs: string[] | null | undefined): T[] =>
  (xs ?? []).flatMap((s) => {
    try {
      return [JSON.parse(s) as T];
    } catch {
      return [];
    }
  });

export async function loadEventRuns(limit = 200): Promise<EventRunRecord[]> {
  if (!upstashConfigured()) return [];
  return parse<EventRunRecord>(await upstashCommand<string[]>(["LRANGE", "event_runs", 0, limit - 1]));
}

export async function loadEventReviews(limit = 1000): Promise<EventReview[]> {
  if (!upstashConfigured()) return [];
  return parse<EventReview>(await upstashCommand<string[]>(["LRANGE", "event_reviews", 0, limit - 1]));
}

/** Totals for the card: triggers, swaps sent and confirmed, data spend, P&L (live and paper apart). */
export function summarizeEvents(runs: EventRunRecord[], reviews: EventReview[]) {
  const live = (r: EventRunRecord) => !r.dryRun && !!r.swap?.receipt?.ok;
  const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
  const liveReviews = reviews.filter((v) => !v.dryRun && v.pnlUsd !== null);
  const paperReviews = reviews.filter((v) => v.dryRun && v.pnlUsd !== null);
  return {
    triggers: runs.length,
    fromWebhook: runs.filter((r) => !r.trigger.manual).length,
    decisions: { buy: runs.filter((r) => r.decision.action === "buy").length, sell: runs.filter((r) => r.decision.action === "sell").length, hold: runs.filter((r) => r.decision.action === "hold").length },
    swaps: runs.filter(live).length,
    dryRunSwaps: runs.filter((r) => r.dryRun && r.swap && !r.swap.error).length,
    swappedUsd: sum(runs.filter(live).map((r) => r.swap!.usd)),
    dataUsd: sum(runs.map((r) => (r.research.spentUsd ?? 0) + (r.research.pendingUsd ?? 0))),
    gasEth: sum(runs.filter(live).map((r) => r.swap!.receipt!.gasEth)),
    pnlUsd: liveReviews.length ? sum(liveReviews.map((v) => v.pnlUsd!)) : null,
    paperPnlUsd: paperReviews.length ? sum(paperReviews.map((v) => v.pnlUsd!)) : null,
    reviewed: { live: liveReviews.length, paper: paperReviews.length },
    lastAt: runs[0]?.at ?? null,
  };
}

/** V2 (trending select): the agent's select cycles, exits and open positions (src/trading/select.ts). */
export type SelectRunRecord = import("../trading/select").SelectRun;
export type ExitRunRecord = import("../trading/select").ExitRun;
export type PositionRecord = import("../trading/select").Position;

export async function loadSelectRuns(limit = 500): Promise<SelectRunRecord[]> {
  if (!upstashConfigured()) return [];
  return parse<SelectRunRecord>(await upstashCommand<string[]>(["LRANGE", "select_runs", 0, limit - 1]));
}

export async function loadExitRuns(limit = 1000): Promise<ExitRunRecord[]> {
  if (!upstashConfigured()) return [];
  return parse<ExitRunRecord>(await upstashCommand<string[]>(["LRANGE", "exit_runs", 0, limit - 1]));
}

/**
 * The track record's runs: the long-kept live lists (perf_selects, perf_exits)
 * joined with the regular lists (which hold the live runs from before those
 * existed), one record per id.
 */
export async function loadPerformanceRuns(): Promise<{ selects: SelectRunRecord[]; exits: ExitRunRecord[] }> {
  if (!upstashConfigured()) return { selects: [], exits: [] };
  const [ps, pe, s, e] = await Promise.all([
    upstashCommand<string[]>(["LRANGE", "perf_selects", 0, -1]),
    upstashCommand<string[]>(["LRANGE", "perf_exits", 0, -1]),
    upstashCommand<string[]>(["LRANGE", "select_runs", 0, -1]),
    upstashCommand<string[]>(["LRANGE", "exit_runs", 0, -1]),
  ]);
  const join = <T extends { id: string; dryRun: boolean }>(a: T[], b: T[]) => {
    const m = new Map<string, T>();
    for (const r of [...b, ...a]) if (!r.dryRun) m.set(r.id, r);
    return [...m.values()];
  };
  return { selects: join(parse<SelectRunRecord>(ps), parse<SelectRunRecord>(s)), exits: join(parse<ExitRunRecord>(pe), parse<ExitRunRecord>(e)) };
}

export async function loadPositions(): Promise<PositionRecord[]> {
  if (!upstashConfigured()) return [];
  const out: PositionRecord[] = [];
  for (const [prefix, chain] of [["trading", "base"], ["trading:sol", "solana"]] as const) {
    for (const side of ["live", "paper"]) {
      const r = (await upstashCommand<string[] | null>(["HGETALL", `${prefix}:positions:${side}`])) ?? [];
      for (let i = 1; i < r.length; i += 2) out.push(...parse<PositionRecord>([r[i]]).map((p) => ({ ...p, chain: p.chain ?? chain })));
    }
  }
  return out;
}
