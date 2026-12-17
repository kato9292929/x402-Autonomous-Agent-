/**
 * Autonomous Trading — AA's event-driven trading, inside the Railway server.
 * Woken by on-chain swaps (watch.ts reads the pools' Swap logs every minute)
 * and by manual test triggers:
 *
 *   accept(event)   dedupe by tx, cooldown; the run starts right away in the
 *                   background
 *   run(event)      research (x402) → decide (Claude) → swap (Uniswap, caps)
 *   reviewDue()     every minute: mark swaps made an hour ago to the pool price
 *
 * One wallet does both jobs: AA's Base wallet (CIRCLE_EVM_WALLET_ID/ADDRESS)
 * pays for the data over x402 and sends the swaps. TRADING_RESERVE_USDC ($10)
 * stays in it for the 06:00 purchases: no data purchase or buy swap here may
 * take the USDC balance below it.
 *
 * State is in Upstash (state.ts); runs and reviews are appended to the lists
 * aa.x402jp.com reads (`event_runs`, `event_reviews`).
 */
import { createHash } from "crypto";
import Anthropic from "@anthropic-ai/sdk";
import { loadSources } from "../spbuy/select";
import { buildEvmPayingClient } from "../probe/evm-client";
import { createCircleEvmSigner } from "../circle/evm-signer";
import type { ProbeClient } from "../probe/types";
import { jstDay, settings, USDC, WETH, type Settings } from "./config";
import type { SwapEvent } from "./swaps";
import { research, researchTargets, type ResearchResult } from "./research";
import { decide, type LlmCall, type TriggerDecision } from "./decide";
import { executeSwap, type SwapRecord } from "./swap";
import { erc20Balance, poolPriceUsd } from "./chain";
import { maxTrustedPerCallUsd } from "./trusted";
import * as state from "./state";
import { watchStatus } from "./watch";

export interface RunOptions {
  manual?: boolean;
  /** Force a dry run even when TRADING_DRY_RUN=false. A request cannot force a live run. */
  dryRun?: boolean;
  /** Skip the decision and swap this (still researched and recorded; caps and reserve apply). */
  force?: { side: "buy" | "sell"; usd: number } | null;
}

export interface EventRun {
  id: string;
  at: string;
  day: string;
  dryRun: boolean;
  trigger: SwapEvent & { manual: boolean };
  research: {
    considered: number;
    bought: Array<{
      key: string;
      host: string;
      path: string;
      method: string;
      verdict: string;
      reason: string;
      quotedUsd: number | null;
      amountUsd: number | null;
      tx: string | null;
      network: string | null;
      checks: Array<{ name: string; result: string; detail: string }> | null;
      /** Whether Claude's decision rested on it; how many decisions in a row did not. */
      usedByLlm?: boolean;
      unusedStreak?: number;
      unusedWhy?: string | null;
    }>;
    spentUsd: number;
    pendingUsd: number;
    skipped: ResearchResult["skipped"];
    /** Data paid per seller (CoinGecko, Nansen, …): select cycles from 2026-12-16. */
    bySellerUsd?: Record<string, number>;
  };
  /** The decision; `llm` without its full input (kept apart, GET /api/trading/runs/:id/llm). */
  decision: Omit<TriggerDecision, "llm"> & { llm: (Omit<LlmCall, "input"> & { inputChars: number; inputSha256: string }) | null };
  /** What was sent to the swap step, after the caps. */
  plan: { side: "buy" | "sell"; usd: number; proposedUsd: number; refused: string | null; forced: boolean } | null;
  /** The wallet: x402 and swaps are the same address. */
  wallets: { x402: string | null; swap: string | null };
  /** USDC in the wallet when the run started, and the reserve kept for the 06:00 purchases. */
  reserve: { usdcAtStart: number | null; reserveUsdc: number };
  swap: SwapRecord | null;
  notes: string[];
  errors: string[];
}

export interface Review {
  runId: string;
  at: string;
  dryRun: boolean;
  side: "buy" | "sell";
  priceThen: number | null;
  priceNow: number;
  usdIn: number;
  /** Mark-to-market P&L at the pool price, gas included (paper P&L for a dry run, from the quote). */
  pnlUsd: number | null;
}

export const RUNS_KEY = "event_runs";
export const REVIEWS_KEY = "event_reviews";
const PER_CALL_DATA_CAP_USD = 0.01;
export const KEEP_S = 30 * 86_400;

const env = () => process.env;
export const wallet = () => {
  const id = env().CIRCLE_EVM_WALLET_ID;
  const address = env().CIRCLE_EVM_WALLET_ADDRESS;
  return id && address ? { id, address } : null;
};
export const creds = () => {
  const apiKey = env().CIRCLE_API_KEY;
  const entitySecret = env().CIRCLE_ENTITY_SECRET;
  return apiKey && entitySecret ? { apiKey, entitySecret } : null;
};

/** What the run reads from outside; replaced in tests. */
const deps = {
  loadSources: () => loadSources(),
  usdcBalance: async (cfg: Settings, address: string): Promise<number | null> => {
    try {
      return Number(await erc20Balance(cfg.baseRpc, USDC, address)) / 1e6;
    } catch {
      return null;
    }
  },
};
export function setTradingDepsForTest(d: Partial<typeof deps>): void {
  Object.assign(deps, d);
  sources = null;
}

let sources: { at: number; value: Awaited<ReturnType<typeof loadSources>> } | null = null;
/** Seller Probe's curated.json and x402 Endpoint lookups, cached 3 hours. */
export async function curated() {
  if (!sources || Date.now() - sources.at > 3 * 3_600_000) sources = { at: Date.now(), value: await deps.loadSources() };
  return sources.value;
}

export function x402Client(capUsd: number): ProbeClient | null {
  const w = wallet();
  if (!w || !creds()) return null;
  let callCap = PER_CALL_DATA_CAP_USD;
  const paying = buildEvmPayingClient({
    signer: createCircleEvmSigner(w.id, w.address as `0x${string}`, "live"),
    allow: (price) => price <= callCap + 1e-9 && price <= capUsd + 1e-9,
  });
  return {
    fetch: paying.fetch,
    lastPaymentHeader: paying.lastPaymentHeader,
    takeChallenge: () => undefined,
    walletAddress: w.address,
    networks: ["eip155:8453"],
    setCallCap: (usd) => {
      callCap = Math.min(usd, maxTrustedPerCallUsd(PER_CALL_DATA_CAP_USD));
    },
  };
}

export const usdcBalance = (cfg: Settings, address: string) => deps.usdcBalance(cfg, address);

/** Claude's call without its full input (that is kept apart for 30 days). */
export async function keepLlm(runId: string, llm: LlmCall | null): Promise<(Omit<LlmCall, "input"> & { inputChars: number; inputSha256: string }) | null> {
  if (!llm) return null;
  const raw = JSON.stringify(llm.input);
  const { input: _input, ...kept } = llm;
  await state.setString(`trading:llm:${runId}`, JSON.stringify(llm), KEEP_S);
  return { ...kept, inputChars: raw.length, inputSha256: createHash("sha256").update(raw).digest("hex") };
}

/** Dedupe and cooldown; the run then starts in the background (or inline when `wait`). */
export async function accept(
  event: SwapEvent,
  opts: RunOptions & { wait?: boolean } = {}
): Promise<{ accepted: boolean; reason: string; run?: EventRun }> {
  const cfg = settings();
  const now = Date.now();
  if (!opts.manual) {
    const last = await state.getString("trading:last_trigger");
    if (last && now - Date.parse(last) < cfg.cooldownMs) return { accepted: false, reason: `cooldown: last trigger ${last}, ${cfg.cooldownMs / 60_000} min` };
  }
  if (event.tx && !(await state.firstSeen(event.tx))) return { accepted: false, reason: `already seen ${event.tx}` };
  // A manual test run neither waits for nor starts the cooldown.
  if (!opts.manual) await state.setString("trading:last_trigger", new Date(now).toISOString(), 86_400);
  if (opts.wait) return { accepted: true, reason: "ran", run: await run(event, opts) };
  run(event, opts).catch((err) => console.error(`[TRADING] run failed: ${String(err)}`));
  return { accepted: true, reason: "started" };
}

export async function run(event: SwapEvent, opts: RunOptions = {}): Promise<EventRun> {
  const cfg = settings();
  const at = new Date();
  const day = jstDay(at);
  const dryRun = cfg.dryRun || opts.dryRun === true;
  const w = wallet();
  const r: EventRun = {
    id: `${at.toISOString()}-${(event.tx || "manual").slice(0, 10)}`,
    at: at.toISOString(),
    day,
    dryRun,
    trigger: { ...event, manual: !!opts.manual },
    research: { considered: 0, bought: [], spentUsd: 0, pendingUsd: 0, skipped: [] },
    decision: { action: "hold", reason: "not decided", sizeUsd: 0, usedData: [], unusedData: [], market: { priceUsd: null, priceFrom: null }, llm: null },
    plan: null,
    wallets: { x402: w?.address ?? null, swap: w?.address ?? null },
    reserve: { usdcAtStart: null, reserveUsdc: cfg.reserveUsdc },
    swap: null,
    notes: [],
    errors: [],
  };
  await state.addDay(day, { triggers: 1 });
  const pool = event.pool || cfg.pools[0];
  r.reserve.usdcAtStart = w ? await usdcBalance(cfg, w.address) : null;

  // 1. Research, within the data budgets and above the reserve.
  let bought: Awaited<ReturnType<typeof research>>["bought"] = [];
  try {
    const today = await state.getDay(day);
    const aboveReserve = r.reserve.usdcAtStart === null ? 0 : Math.max(0, r.reserve.usdcAtStart - cfg.reserveUsdc);
    const dailyLeft = Math.max(0, Math.min(cfg.dataDailyUsd - today.data_usd, aboveReserve));
    if (r.reserve.usdcAtStart !== null && aboveReserve < cfg.dataPerTriggerUsd) {
      r.notes.push(`data not bought: USDC ${r.reserve.usdcAtStart.toFixed(2)} leaves less than $${cfg.dataPerTriggerUsd} above the $${cfg.reserveUsdc} reserve`);
    } else {
      const src = await curated();
      const { targets, considered } = researchTargets(src.items, src.catalog, at);
      r.research.considered = considered;
      const client = x402Client(Math.min(cfg.dataPerTriggerUsd, dailyLeft));
      if (!client) r.notes.push("wallet or Circle credentials not configured: data not paid");
      const res = await research(targets, { client, perTriggerUsd: cfg.dataPerTriggerUsd, dailyLeftUsd: dailyLeft });
      bought = res.bought;
      r.research.spentUsd = res.spentUsd;
      r.research.pendingUsd = res.pendingUsd;
      r.research.skipped = res.skipped;
      r.research.bought = res.bought.map((b) => ({
        key: b.key,
        host: b.record.host,
        path: new URL(b.record.request.url).pathname,
        method: b.record.request.method,
        verdict: b.record.verdict,
        reason: b.record.verdict_reason,
        quotedUsd: b.record.quoted_usd,
        amountUsd: b.record.amount_usd,
        tx: b.record.tx,
        network: b.record.network,
        checks: b.record.checks,
      }));
      await state.addDay(day, { data_usd: res.spentUsd + res.pendingUsd });
    }
  } catch (err) {
    r.errors.push(`research: ${String(err).slice(0, 300)}`);
  }

  // 2. Decide: Claude reads the trigger and the bought data (code-side guards in decide.ts).
  try {
    const balances = w
      ? await Promise.all([erc20Balance(cfg.baseRpc, USDC, w.address), erc20Balance(cfg.baseRpc, WETH, w.address)])
          .then(([u, x]) => ({ usdc: Number(u) / 1e6, weth: Number(x) / 1e18 }))
          .catch(() => null)
      : null;
    const today = await state.getDay(day);
    const leftToday = Math.max(0, cfg.swapDailyMaxUsd - today.swap_usd);
    const key = env().ANTHROPIC_API_KEY;
    const d = key
      ? await decide(event, bought, pool, {
          client: new Anthropic({ apiKey: key }),
          model: cfg.llmModel,
          effort: cfg.llmEffort,
          // Claude is told the USDC it may use: the balance less the reserve.
          caps: { swapMaxUsd: cfg.swapMaxUsd, swapLeftTodayUsd: leftToday, slippagePct: cfg.slippagePct },
          balances: balances ? { usdc: Math.max(0, balances.usdc - cfg.reserveUsdc), weth: balances.weth } : null,
        })
      : null;
    if (!d) r.decision = { ...r.decision, reason: "ANTHROPIC_API_KEY not configured: no decision" };
    else {
      const { llm, ...rest } = d;
      r.decision = { ...rest, llm: await keepLlm(r.id, llm) };
      // Which bought data Claude used; a run of "not used" per key shows in the record.
      if (llm && llm.output && !llm.error) {
        const streaks = await state.getUnusedStreaks();
        for (const b of r.research.bought) {
          const used = d.usedData.includes(b.key);
          const streak = used ? 0 : (streaks[b.key] ?? 0) + 1;
          await state.setUnusedStreak(b.key, streak);
          b.usedByLlm = used;
          b.unusedStreak = streak;
          b.unusedWhy = d.unusedData.find((u) => u.key === b.key)?.why ?? null;
        }
      }
    }
  } catch (err) {
    r.errors.push(`decide: ${String(err).slice(0, 300)}`);
  }

  // 3. Swap, within the caps and above the reserve. Over a cap → not sent, never cut down.
  const side = opts.force?.side ?? (r.decision.action === "hold" ? null : r.decision.action);
  if (side) {
    const proposed = opts.force?.usd ?? r.decision.sizeUsd;
    const leftToday = Math.max(0, cfg.swapDailyMaxUsd - (await state.getDay(day)).swap_usd);
    const usdcNow = w ? await usdcBalance(cfg, w.address) : null;
    const refused =
      proposed > cfg.swapMaxUsd + 1e-9
        ? `over the per-swap cap $${cfg.swapMaxUsd}`
        : proposed > leftToday + 1e-9
          ? `over the daily cap $${cfg.swapDailyMaxUsd} (left $${leftToday.toFixed(2)})`
          : side === "buy" && usdcNow !== null && usdcNow - proposed < cfg.reserveUsdc - 1e-9
            ? `would take USDC ${usdcNow.toFixed(2)} below the $${cfg.reserveUsdc} reserve`
            : null;
    r.plan = { side, usd: proposed, proposedUsd: proposed, refused, forced: !!opts.force };
    const c = creds();
    const price = r.decision.market.priceUsd ?? (await poolPriceUsd(cfg.baseRpc, pool).catch(() => null));
    if (refused) r.notes.push(`swap not sent: $${proposed.toFixed(2)} is ${refused}`);
    else if (proposed < 0.5) r.notes.push(`swap not sent: $${proposed.toFixed(2)} is below $0.50`);
    else if (!w || !c || !env().UNISWAP_API_KEY) r.notes.push("wallet, Circle credentials or UNISWAP_API_KEY not configured: swap not attempted");
    else if (side === "sell" && !price) r.notes.push("no WETH price to size a sell");
    else {
      r.swap = await executeSwap(
        { side, usd: proposed, priceUsd: price ?? 0 },
        {
          creds: c,
          walletId: w.id,
          wallet: w.address,
          signer: createCircleEvmSigner(w.id, w.address as `0x${string}`, "live"),
          uniswapKey: env().UNISWAP_API_KEY!,
          rpcUrl: cfg.baseRpc,
          slippagePct: cfg.slippagePct,
          quoteMaxAgeMs: cfg.quoteMaxAgeMs,
          dryRun,
        }
      );
      if (!dryRun && r.swap.receipt?.ok) await state.addDay(day, { swap_usd: proposed, swaps: 1 });
      if (r.swap.quote || r.swap.receipt) await state.scheduleReview(r.id, Date.now() + cfg.reviewAfterSec * 1000);
    }
  }

  await state.setString(`trading:run:${r.id}`, JSON.stringify(r), KEEP_S);
  await state.publish(RUNS_KEY, r);
  console.log(`[TRADING] ${r.id} ${r.decision.action}${r.swap ? ` swap ${r.swap.side} $${r.swap.usd} ${r.swap.error ?? r.swap.circle?.txHash ?? "dry"}` : ""}`);
  return r;
}

/** Mark one swap to the pool price. A dry run is marked from its quote (paper). */
export async function review(runId: string): Promise<Review | null> {
  const raw = await state.getString(`trading:run:${runId}`);
  if (!raw) return null;
  const r = JSON.parse(raw) as EventRun;
  const s = r.swap;
  if (!s) return null;
  const cfg = settings();
  const priceNow = await poolPriceUsd(cfg.baseRpc, r.trigger.pool || cfg.pools[0]);
  const buy = s.side === "buy";
  let pnl: number | null = null;
  if (s.receipt?.ok) {
    const weth = Number(BigInt(buy ? s.receipt.amountOut : s.receipt.amountIn)) / 1e18;
    const usdc = Number(BigInt(buy ? s.receipt.amountIn : s.receipt.amountOut)) / 1e6;
    pnl = (buy ? weth * priceNow - usdc : usdc - weth * priceNow) - (s.receipt.gasEth + (s.approval.gasEth ?? 0)) * priceNow;
  } else if (s.quote?.amountOut) {
    const out = Number(BigInt(s.quote.amountOut));
    const inn = Number(BigInt(s.amountIn));
    pnl = buy ? (out / 1e18) * priceNow - inn / 1e6 : out / 1e6 - (inn / 1e18) * priceNow;
  }
  const v: Review = {
    runId,
    at: new Date().toISOString(),
    dryRun: r.dryRun,
    side: s.side,
    priceThen: s.fillPriceUsd ?? r.decision.market.priceUsd,
    priceNow,
    usdIn: s.usd,
    pnlUsd: pnl === null ? null : Math.round(pnl * 1e4) / 1e4,
  };
  await state.publish(REVIEWS_KEY, v);
  return v;
}

/** Run the reviews that are due (called every minute by index.ts). */
export async function reviewDue(): Promise<number> {
  const ids = await state.takeDueReviews(Date.now());
  for (const id of ids) {
    try {
      await review(id);
    } catch (err) {
      console.warn(`[TRADING] review ${id}: ${String(err)}`);
    }
  }
  return ids.length;
}

/** Claude's full input and output for one run. */
export async function llmIo(runId: string): Promise<unknown> {
  const raw = await state.getString(`trading:llm:${runId}`);
  return raw ? JSON.parse(raw) : null;
}

export async function status() {
  const cfg = settings();
  const day = jstDay();
  const w = wallet();
  return {
    dryRun: cfg.dryRun,
    pools: cfg.pools,
    caps: {
      minEventUsd: cfg.minEventUsd,
      cooldownMin: cfg.cooldownMs / 60_000,
      dataPerTriggerUsd: cfg.dataPerTriggerUsd,
      dataDailyUsd: cfg.dataDailyUsd,
      swapMaxUsd: cfg.swapMaxUsd,
      swapDailyMaxUsd: cfg.swapDailyMaxUsd,
      slippagePct: cfg.slippagePct,
      quoteMaxAgeSec: cfg.quoteMaxAgeMs / 1000,
      reviewAfterSec: cfg.reviewAfterSec,
      reserveUsdc: cfg.reserveUsdc,
    },
    today: { day, ...(await state.getDay(day)) },
    lastTriggerAt: await state.getString("trading:last_trigger"),
    watch: await watchStatus(),
    wallet: w?.address ?? null,
    usdc: w ? await usdcBalance(cfg, w.address) : null,
    dataUnused: await state.getUnusedStreaks(),
    llm: { model: cfg.llmModel, effort: cfg.llmEffort },
    configured: {
      claude: !!env().ANTHROPIC_API_KEY,
      circle: !!creds() && !!w,
      uniswap: !!env().UNISWAP_API_KEY,
      watch: cfg.watch,
      trigger: !!env().TRADING_TRIGGER_TOKEN,
    },
  };
}
