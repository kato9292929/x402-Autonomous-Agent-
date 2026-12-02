/**
 * The event-driven agent's records (edge/, Cloudflare Workers), read for
 * aa.x402jp.com. The agent appends each run to the Upstash list `event_runs`
 * and each review (P&L an hour after a swap) to `event_reviews`; this server
 * only reads them. Kept apart from the 06:00 purchase's records.
 */
import { upstashCommand, upstashConfigured } from "./upstash-rest";

/** As written by edge/src/agent.ts (EventRun); only the fields read here are typed. */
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
  swap: {
    side: "buy" | "sell";
    usd: number;
    dryRun: boolean;
    quote?: { amountOut?: string; route?: string | null } | null;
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
