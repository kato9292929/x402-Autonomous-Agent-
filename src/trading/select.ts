/**
 * V2 (2026-12-06): Autonomous Trading picks what to trade from CoinGecko's Base
 * trending pools, buys it with USDC and sells it back to USDC by fixed rules.
 *
 *   selectCycle()   every TRADING_SELECT_EVERY_MIN (60):
 *                   trending list (x402) → code filters → sellability (round-trip
 *                   Uniswap quotes) → token info for the top N (x402) → Claude
 *                   picks 0 or 1 → caps → USDC → token on Uniswap
 *   exitReview()    every TRADING_EXIT_EVERY_MIN (5): each position is quoted back
 *                   to USDC on Uniswap and sold, in code (no Claude), at
 *                   +TAKE_PROFIT%, −STOP_LOSS% or after MAX_HOLD_H
 *   exitPosition()  a manual sell (POST /api/trading/sell)
 *
 * Caps the code enforces, whatever Claude proposes: $5 a buy, $20 of open
 * positions at cost, 3 tokens, $0.50 of data a day, and the $10 USDC reserve.
 * An over-cap proposal is recorded with the reason and not sent.
 *
 * A dry run (the default) buys the data, asks Claude, quotes, signs the Permit2
 * message and builds /swap; nothing is sent. Its positions are paper positions,
 * kept apart and exited by the same rules from quotes.
 *
 * Records: `select_runs` and `exit_runs` (Upstash lists read by aa.x402jp.com),
 * open positions in `trading:positions:live|paper`.
 */
import Anthropic from "@anthropic-ai/sdk";
import { createCircleEvmSigner } from "../circle/evm-signer";
import { DEFAULT_POOL, jstDay, settings, USDC, type Settings } from "./config";
import { research, type Bought, type ResearchResult } from "./research";
import { coingeckoBase, filterPools, parseTrending, sellability, tokenInfoTarget, trendingTarget, type FilterResult, type Sellability } from "./trending";
import { pick, dataKey, type Candidate, type PickDecision } from "./pick";
import { asCandidatePool, filterStocks, parseStocks, stocksTarget, type StockFilter, type StockRead } from "./stocks";
import { firstQuote, orderFrom, swapVia, type Venue } from "./venue";
import { isTokenizedStock, tradingDaysBetween, usMarket, type MarketState } from "./market";
import { toUnits, type SwapDeps, type SwapRecord } from "./swap";
import { erc20Balance, poolPriceUsd } from "./chain";
import { creds, curated, keepLlm, usdcBalance, wallet, x402Client, KEEP_S } from "./agent";
import type { EventRun } from "./agent";
import * as state from "./state";

export const SELECT_RUNS_KEY = "select_runs";
export const EXIT_RUNS_KEY = "exit_runs";
const posKey = (dryRun: boolean) => `trading:positions:${dryRun ? "paper" : "live"}`;
const BLOCKED_KEY = "trading:blocked";
/** A failed sell is tried again after this long, not every review. */
const SELL_RETRY_MS = 30 * 60_000;

export interface Position {
  token: string;
  symbol: string | null;
  decimals: number | null;
  /** The trending pool it was picked from ("" for a tokenized stock). */
  pool: string;
  source?: "trending" | "stocks";
  /** A tokenized stock (exits on the stock rules, by US trading days). */
  stock?: boolean;
  /** Where it was bought, and where it is quoted and sold first. */
  venue?: Venue;
  dryRun: boolean;
  /** Raw token units held (live: received in the receipt; paper: the quote's output). */
  amount: string;
  /** USDC paid. */
  costUsd: number;
  /** Gas of the buy (approval + swap), USD. */
  gasUsd: number;
  openedAt: string;
  runId: string;
  /** The last review: the Uniswap quote back to USDC. */
  last?: { at: string; valueUsd: number | null; pnlPct: number | null; error?: string | null } | null;
  sellFailedAt?: string | null;
}

export type ExitReason = "take_profit" | "stop_loss" | "expiry" | "manual" | "transfer_fee";

export interface SelectRun {
  kind: "select";
  id: string;
  at: string;
  day: string;
  dryRun: boolean;
  manual: boolean;
  /** Same shape as V1's, so paid-apis and the ledger read it the same way. */
  research: EventRun["research"];
  /** The trending list as seen (no raw bodies). */
  trending: Array<{ rank: number; pool: string; name: string | null; dex: string | null; token: string; symbol: string | null; quote: string | null; reserveUsd: number | null; volume24hUsd: number | null; ageH: number | null; susReports: number | null; h1Pct: number | null; h24Pct: number | null }> | null;
  filters: { passed: number; counts: FilterResult["counts"]; dropped: FilterResult["dropped"] } | null;
  sellability: Sellability[];
  /** Survivors whose sellability was not checked (the top N was already found). */
  notChecked: Array<{ token: string; symbol: string | null }>;
  candidates: Array<{ token: string; symbol: string | null; rank: number; info: string; source?: "trending" | "stocks"; venue?: Venue | null }>;
  /** Tokenized stocks read this cycle (base.org/stocks). */
  stocks?: { seen: StockRead[]; passed: number; dropped: StockFilter["dropped"] } | null;
  /** The US market when the cycle ran (stocks are bought only while it is open). */
  market?: MarketState;
  decision: Omit<PickDecision, "llm"> & { llm: Awaited<ReturnType<typeof keepLlm>> };
  plan: { token: string; symbol: string | null; usd: number; refused: string | null; forced: boolean } | null;
  wallets: { x402: string | null; swap: string | null };
  reserve: { usdcAtStart: number | null; reserveUsdc: number };
  swap: SwapRecord | null;
  /** Gas of the buy in USD (live: receipt × ETH price; paper: the quote's estimate). */
  gasUsd: number | null;
  position: Position | null;
  notes: string[];
  errors: string[];
}

export interface ExitRun {
  kind: "exit";
  id: string;
  at: string;
  day: string;
  dryRun: boolean;
  token: string;
  symbol: string | null;
  reason: ExitReason;
  position: Position;
  /** The quote that triggered it. */
  valueUsd: number | null;
  pnlPct: number | null;
  swap: SwapRecord | null;
  /** USDC received (live: receipt; paper: quote). */
  proceedsUsd: number | null;
  gasUsd: number | null;
  /** proceeds − cost of the position. */
  realizedUsd: number | null;
  notes: string[];
  errors: string[];
}

const env = () => process.env;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);

export async function positions(dryRun: boolean): Promise<Position[]> {
  return Object.values(await state.hashGetAll<Position>(posKey(dryRun))).sort((a, b) => (a.openedAt < b.openedAt ? -1 : 1));
}
export const blocked = () => state.hashGetAll<{ at: string; reason: string }>(BLOCKED_KEY);

/** Swap deps from the environment, or why they are missing. */
function swapDeps(cfg: Settings, dryRun: boolean): SwapDeps | string {
  const w = wallet();
  const c = creds();
  if (!w || !c || !env().UNISWAP_API_KEY) return "wallet, Circle credentials or UNISWAP_API_KEY not configured";
  return {
    creds: c,
    walletId: w.id,
    wallet: w.address,
    signer: createCircleEvmSigner(w.id, w.address as `0x${string}`, "live"),
    uniswapKey: env().UNISWAP_API_KEY!,
    rpcUrl: cfg.baseRpc,
    slippagePct: cfg.tokenSlippagePct,
    quoteMaxAgeMs: cfg.quoteMaxAgeMs,
    dryRun,
  };
}

/** Gas of a swap in USD: live from the receipt at the ETH price now, paper from the quote. */
async function gasUsdOf(cfg: Settings, s: SwapRecord): Promise<number | null> {
  if (s.dryRun) return s.quote?.gasFeeUsd ?? null;
  const eth = (s.receipt?.gasEth ?? 0) + (s.approval.gasEth ?? 0);
  if (!eth) return 0;
  const p = await poolPriceUsd(cfg.baseRpc, DEFAULT_POOL).catch(() => null);
  return p ? r6(eth * p) : null;
}

export interface SelectOptions {
  manual?: boolean;
  /** Force a dry run; a request can never force a live one. */
  dryRun?: boolean;
  /** Lower the per-buy cap for this cycle (never raise it). */
  maxBuyUsd?: number;
  /** Skip Claude and buy this candidate for this amount (still filtered, checked and capped). */
  force?: { token: string; usd: number } | null;
}

/** What the cycle reaches outside for; replaced in tests. */
const outside = {
  research,
  x402Client,
  claude: (apiKey: string): Pick<Anthropic, "beta"> => new Anthropic({ apiKey }),
  market: (ms: number): MarketState => usMarket(ms),
};
export function setSelectDepsForTest(d: Partial<typeof outside>): void {
  Object.assign(outside, d);
}

let selecting = false;

export async function selectCycle(opts: SelectOptions = {}): Promise<SelectRun | null> {
  if (selecting) return null;
  selecting = true;
  try {
    return await runSelect(opts);
  } finally {
    selecting = false;
  }
}

async function runSelect(opts: SelectOptions): Promise<SelectRun> {
  const cfg = settings();
  const at = new Date();
  const day = jstDay(at);
  const dryRun = cfg.dryRun || opts.dryRun === true;
  const buyMax = opts.maxBuyUsd && opts.maxBuyUsd > 0 ? Math.min(cfg.buyMaxUsd, opts.maxBuyUsd) : cfg.buyMaxUsd;
  const w = wallet();
  const r: SelectRun = {
    kind: "select",
    id: `${at.toISOString()}-select`,
    at: at.toISOString(),
    day,
    dryRun,
    manual: !!opts.manual,
    research: { considered: 0, bought: [], spentUsd: 0, pendingUsd: 0, skipped: [] },
    trending: null,
    filters: null,
    sellability: [],
    notChecked: [],
    candidates: [],
    decision: { action: "none", token: null, symbol: null, sizeUsd: 0, reason: "not decided", usedData: [], unusedData: [], llm: null },
    plan: null,
    wallets: { x402: w?.address ?? null, swap: w?.address ?? null },
    reserve: { usdcAtStart: null, reserveUsdc: cfg.reserveUsdc },
    swap: null,
    gasUsd: null,
    position: null,
    notes: [],
    errors: [],
  };
  const finish = async () => {
    await state.setString(`trading:run:${r.id}`, JSON.stringify(r), KEEP_S);
    await state.publish(SELECT_RUNS_KEY, r);
    console.log(`[TRADING] select ${r.id}${r.dryRun ? " (dry)" : ""}: ${r.decision.action}${r.decision.symbol ? ` ${r.decision.symbol} $${r.decision.sizeUsd}` : ""}${r.swap ? ` swap ${r.swap.error ?? r.swap.circle?.txHash ?? "built"}` : ""} — ${r.notes.at(-1) ?? ""}`);
    return r;
  };
  await state.addDay(day, { selects: 1 });

  // 0. Room to buy: otherwise no data is bought this hour.
  const held = await positions(dryRun);
  const heldCost = held.reduce((a, p) => a + p.costUsd, 0);
  if (held.length >= cfg.maxTokens) {
    r.notes.push(`${held.length} tokens held (max ${cfg.maxTokens}): nothing bought this cycle, no data bought`);
    return finish();
  }
  if (heldCost > cfg.heldMaxUsd - 0.5 + 1e-9) {
    r.notes.push(`$${heldCost.toFixed(2)} held at cost (max $${cfg.heldMaxUsd}): nothing bought this cycle, no data bought`);
    return finish();
  }
  r.reserve.usdcAtStart = w ? await usdcBalance(cfg, w.address) : null;
  const aboveReserve = r.reserve.usdcAtStart === null ? 0 : Math.max(0, r.reserve.usdcAtStart - cfg.reserveUsdc);
  const today = await state.getDay(day);
  const dailyLeft = Math.max(0, Math.min(cfg.dataDailyUsd - today.data_usd, aboveReserve));
  const budget = Math.min(cfg.dataPerSelectUsd, dailyLeft);
  if (r.reserve.usdcAtStart !== null && aboveReserve < cfg.dataPerSelectUsd) {
    r.notes.push(`data not bought: USDC ${r.reserve.usdcAtStart.toFixed(2)} leaves less than $${cfg.dataPerSelectUsd} above the $${cfg.reserveUsdc} reserve`);
    return finish();
  }
  const client = outside.x402Client(budget);
  if (!client) {
    r.notes.push("wallet or Circle credentials not configured: data not paid");
    return finish();
  }

  // 1. The trending list, through Seller Probe's CoinGecko endpoint.
  const src = await curated().catch((e) => {
    r.errors.push(`Seller Probe: ${err(e)}`);
    return null;
  });
  const base = src ? coingeckoBase(src.items, src.catalog, at) : null;
  if (!base) {
    r.notes.push("Seller Probe does not list CoinGecko's onchain token endpoint as described today: no trending data bought");
    return finish();
  }
  const spent = { usd: 0 };
  const buy = async (list: Array<{ key: string; target: ReturnType<typeof trendingTarget> }>): Promise<ResearchResult> => {
    const res = await outside.research(list, { client, perTriggerUsd: budget - spent.usd, dailyLeftUsd: dailyLeft - spent.usd, path: "trending-select" });
    spent.usd += res.spentUsd + res.pendingUsd;
    r.research.spentUsd = r6(r.research.spentUsd + res.spentUsd);
    r.research.pendingUsd = r6(r.research.pendingUsd + res.pendingUsd);
    r.research.skipped.push(...res.skipped);
    r.research.considered += list.length;
    for (const b of res.bought) r.research.bought.push(summarize(b));
    await state.addDay(day, { data_usd: res.spentUsd + res.pendingUsd });
    return res;
  };
  const blockedNow = new Set(Object.keys(await blocked()));
  const market = outside.market(at.getTime());
  r.market = market;
  const heldSet = new Set(held.map((p) => p.token));
  const uniKey = env().UNISWAP_API_KEY ?? null;
  const sellOpts = { testUsd: cfg.filters.sellTestUsd, maxLossPct: cfg.filters.maxRoundTripLossPct, slippagePct: cfg.tokenSlippagePct, wallet: w?.address ?? "", uniswapKey: uniKey };
  const cands: Candidate[] = [];

  // 1–4a. Trending: list → code filters → sellability (top N) → token info.
  const tr = await buy([{ key: "trending", target: trendingTarget(base) }]);
  const trending = tr.bought[0];
  if (!trending || trending.record.verdict !== "as_described" || !trending.json) {
    r.notes.push(`trending list not usable: ${trending ? `${trending.record.verdict} — ${trending.record.verdict_reason.slice(0, 160)}` : tr.skipped[0]?.reason ?? "not bought"}`);
  } else {
    const pools = parseTrending(trending.json, at);
    r.trending = pools.map((p) => ({ rank: p.rank, pool: p.address, name: p.name, dex: p.dex, token: p.base.address, symbol: p.base.symbol, quote: p.quote.symbol, reserveUsd: p.reserveUsd, volume24hUsd: p.volume24hUsd, ageH: p.ageH === null ? null : Math.round(p.ageH * 10) / 10, susReports: p.susReports, h1Pct: p.priceChangePct.h1 ?? null, h24Pct: p.priceChangePct.h24 ?? null }));
    const f = filterPools(pools, cfg.filters, { held: heldSet, blocked: blockedNow, marketOpen: market.open, isStock: (t) => isTokenizedStock(t, cfg.stockTokens) });
    r.filters = { passed: f.passed.length, counts: f.counts, dropped: f.dropped };
    if (!f.passed.length) r.notes.push(`none of ${pools.length} trending pools passed the filters`);
    else if (!w) r.notes.push("wallet not configured: sellability not checked");
    else {
      const ok: Array<{ pool: (typeof f.passed)[number]; sell: Sellability }> = [];
      for (const p of f.passed) {
        if (ok.length >= cfg.tokenInfoTop) {
          r.notChecked.push({ token: p.base.address, symbol: p.base.symbol });
          continue;
        }
        const s = await sellability(p.base, sellOpts);
        r.sellability.push(s);
        if (s.ok) ok.push({ pool: p, sell: s });
      }
      if (!ok.length) r.notes.push(`none of ${f.passed.length} filtered trending tokens passed the sellability check`);
      else {
        const info = await buy(ok.map((c) => ({ key: dataKey.info({ pool: c.pool } as Candidate), target: tokenInfoTarget(base, c.pool.base.address) })));
        for (const c of ok) {
          const b = info.bought.find((x) => x.key === dataKey.info({ pool: c.pool } as Candidate)) ?? null;
          const state_ = b ? b.record.verdict : info.skipped.find((s) => s.key === dataKey.info({ pool: c.pool } as Candidate))?.reason ?? "not bought";
          r.candidates.push({ token: c.pool.base.address, symbol: c.pool.base.symbol, rank: c.pool.rank, info: state_, source: "trending", venue: c.sell.venue });
          if (b && b.record.verdict === "as_described") cands.push({ pool: c.pool, sell: c.sell, info: b, source: "trending" });
        }
      }
    }
  }

  // 4b. Tokenized stocks: one call for all of them → liquidity and volume floors → sellability.
  let stocksData: Bought | null = null;
  if (cfg.stockTokens.length && !market.open) r.notes.push(`stocks not considered: ${market.reason}`);
  if (cfg.stockTokens.length && market.open) {
    const st = await buy([{ key: "stocks", target: stocksTarget(base, cfg.stockTokens.map((t) => t.address)) }]);
    const b = st.bought[0];
    if (!b || b.record.verdict !== "as_described" || !b.json) {
      r.notes.push(`stock data not usable: ${b ? `${b.record.verdict} — ${b.record.verdict_reason.slice(0, 160)}` : st.skipped[0]?.reason ?? "not bought"}`);
    } else {
      stocksData = b;
      const reads = parseStocks(b.json, cfg.stockTokens);
      const sf = filterStocks(reads, cfg.filters, { held: heldSet, blocked: blockedNow, taken: new Set(cands.map((c) => c.pool.base.address)) });
      r.stocks = { seen: reads, passed: sf.passed.length, dropped: sf.dropped };
      for (const s of w ? sf.passed : []) {
        const p = asCandidatePool(s);
        const sell = await sellability(p.base, sellOpts);
        r.sellability.push(sell);
        if (!sell.ok) continue;
        r.candidates.push({ token: s.address, symbol: s.symbol, rank: 0, info: "stocks", source: "stocks", venue: sell.venue });
        cands.push({ pool: p, sell, info: null, source: "stocks" });
      }
    }
  }
  if (!cands.length || !w) {
    r.notes.push(w ? "no candidate left after the filters, the sellability check and Seller Probe's checks: nothing to decide on" : "wallet not configured: sellability not checked");
    return finish();
  }

  // 5. Claude picks 0 or 1 (or the request forces one).
  const usdcAvail = r.reserve.usdcAtStart === null ? null : Math.max(0, r.reserve.usdcAtStart - cfg.reserveUsdc - spent.usd);
  let d: PickDecision;
  if (opts.force) {
    const c = cands.find((x) => x.pool.base.address === opts.force!.token.toLowerCase());
    d = c
      ? { action: "buy", token: c.pool.base.address, symbol: c.pool.base.symbol, sizeUsd: opts.force.usd, reason: "forced by a manual request", usedData: [], unusedData: [], llm: null }
      : { action: "none", token: null, symbol: null, sizeUsd: 0, reason: `forced token ${opts.force.token} is not among the candidates`, usedData: [], unusedData: [], llm: null };
  } else if (!env().ANTHROPIC_API_KEY) {
    d = { action: "none", token: null, symbol: null, sizeUsd: 0, reason: "ANTHROPIC_API_KEY not configured: no decision", usedData: [], unusedData: [], llm: null };
  } else {
    d = await pick(
      cands,
      { buyMaxUsd: buyMax, heldMaxUsd: cfg.heldMaxUsd, heldCostUsd: heldCost, maxTokens: cfg.maxTokens, heldCount: held.length, usdcAvailable: usdcAvail, takeProfitPct: cfg.takeProfitPct, stopLossPct: cfg.stopLossPct, maxHoldH: cfg.maxHoldMs / 3_600_000, stock: { takeProfitPct: cfg.stockTakeProfitPct, stopLossPct: cfg.stockStopLossPct, maxHoldTradingDays: cfg.stockMaxHoldDays }, usMarket: market.reason },
      held.map((p) => ({ token: p.token, symbol: p.symbol, costUsd: p.costUsd, valueUsd: p.last?.valueUsd ?? null, openedAt: p.openedAt })),
      { client: outside.claude(env().ANTHROPIC_API_KEY!), model: cfg.llmModel, effort: cfg.llmEffort },
      stocksData
    );
  }
  const { llm, ...rest } = d;
  r.decision = { ...rest, llm: await keepLlm(r.id, llm) };
  if (d.action !== "buy" || !d.token) {
    r.notes.push(`no buy: ${d.reason.slice(0, 200)}`);
    return finish();
  }

  // 6. Caps. Over a cap → recorded and not sent (never cut down).
  const usdcNow = await usdcBalance(cfg, w.address);
  const usd = d.sizeUsd;
  const refused =
    usd > buyMax + 1e-9
      ? `over the per-buy cap $${buyMax}`
      : heldCost + usd > cfg.heldMaxUsd + 1e-9
        ? `would take positions to $${(heldCost + usd).toFixed(2)} at cost (max $${cfg.heldMaxUsd})`
        : held.length + 1 > cfg.maxTokens
          ? `over ${cfg.maxTokens} tokens`
          : usdcNow !== null && usdcNow - usd < cfg.reserveUsdc - 1e-9
            ? `would take USDC ${usdcNow.toFixed(2)} below the $${cfg.reserveUsdc} reserve`
            : usd < 0.5
              ? "below $0.50"
              : null;
  r.plan = { token: d.token, symbol: d.symbol, usd, refused, forced: !!opts.force };
  if (refused) {
    r.notes.push(`buy not sent: $${usd.toFixed(2)} of ${d.symbol} is ${refused}`);
    return finish();
  }
  const deps = swapDeps(cfg, dryRun);
  if (typeof deps === "string") {
    r.notes.push(`${deps}: buy not attempted`);
    return finish();
  }

  // 7. USDC → token, on the venue whose round trip passed.
  const c = cands.find((x) => x.pool.base.address === d.token)!;
  const venue: Venue = c.sell.venue ?? "uniswap";
  r.swap = await swapVia(venue, { side: "buy", tokenIn: USDC, tokenOut: d.token, amountIn: toUnits(usd, 6), usd }, deps);
  r.gasUsd = await gasUsdOf(cfg, r.swap);
  const got = dryRun ? r.swap.quote?.amountOut : r.swap.receipt?.ok ? r.swap.receipt.amountOut : undefined;
  if (r.swap.error || !got || BigInt(got) <= 0n) {
    r.notes.push(`buy failed: ${r.swap.error ?? "nothing received"}`);
    return finish();
  }
  const pos: Position = {
    token: d.token,
    symbol: d.symbol,
    decimals: c.pool.base.decimals,
    pool: c.pool.address,
    source: c.source ?? "trending",
    stock: c.source === "stocks" || isTokenizedStock(c.pool.base, cfg.stockTokens),
    venue,
    dryRun,
    amount: got,
    costUsd: dryRun ? usd : Number(BigInt(r.swap.receipt!.amountIn)) / 1e6,
    gasUsd: r.gasUsd ?? 0,
    openedAt: new Date().toISOString(),
    runId: r.id,
    last: null,
  };
  await state.hashSet(posKey(dryRun), pos.token, pos);
  r.position = pos;
  if (!dryRun) await state.addDay(day, { buys: 1, swap_usd: pos.costUsd });
  r.notes.push(`${dryRun ? "paper " : ""}bought ${d.symbol} for $${pos.costUsd.toFixed(2)}`);

  // A transfer fee the quotes did not show: the wallet received clearly less than quoted.
  if (!dryRun && r.swap.quote?.amountOut) {
    const quoted = BigInt(r.swap.quote.amountOut);
    const floor = (quoted * BigInt(Math.round((100 - cfg.tokenSlippagePct - 0.5) * 100))) / 10_000n;
    if (BigInt(got) < floor) {
      const short = 100 - Number((BigInt(got) * 10_000n) / quoted) / 100;
      r.notes.push(`received ${short.toFixed(2)}% less than quoted: treated as a transfer fee, token blocked and sold`);
      await state.hashSet(BLOCKED_KEY, pos.token, { at: new Date().toISOString(), reason: `received ${short.toFixed(2)}% less than quoted (${r.id})` });
      await exitPosition(pos.token, "transfer_fee", { dryRun: false }).catch((e) => r.errors.push(`transfer-fee exit: ${err(e)}`));
    }
  }
  return finish();
}

function summarize(b: Bought): EventRun["research"]["bought"][number] {
  return {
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
  };
}

/**
 * The rule a position meets now, if any.
 * A tokenized stock: +stockTakeProfit / −stockStopLoss / stockMaxHoldDays US
 * trading days; while the US market is closed only the stop loss applies.
 */
export function exitRule(
  p: Pick<Position, "openedAt" | "stock">,
  pnlPct: number | null,
  cfg: Pick<Settings, "takeProfitPct" | "stopLossPct" | "maxHoldMs" | "stockTakeProfitPct" | "stockStopLossPct" | "stockMaxHoldDays">,
  nowMs: number,
  market: Pick<MarketState, "open"> = usMarket(nowMs)
): ExitReason | null {
  if (p.stock) {
    if (pnlPct !== null && pnlPct <= -cfg.stockStopLossPct) return "stop_loss";
    if (!market.open) return null;
    if (pnlPct !== null && pnlPct >= cfg.stockTakeProfitPct) return "take_profit";
    if (tradingDaysBetween(Date.parse(p.openedAt), nowMs) >= cfg.stockMaxHoldDays) return "expiry";
    return null;
  }
  if (pnlPct !== null && pnlPct >= cfg.takeProfitPct) return "take_profit";
  if (pnlPct !== null && pnlPct <= -cfg.stopLossPct) return "stop_loss";
  if (nowMs - Date.parse(p.openedAt) >= cfg.maxHoldMs) return "expiry";
  return null;
}

let exiting = false;

/** Quote every position back to USDC and sell those that meet a rule. */
export async function exitReview(nowMs = Date.now()): Promise<ExitRun[]> {
  if (exiting) return [];
  exiting = true;
  try {
    const cfg = settings();
    const out: ExitRun[] = [];
    const w = wallet();
    const key = env().UNISWAP_API_KEY ?? null;
    if (!w) return out;
    for (const dryRun of [false, true]) {
      for (const p of await positions(dryRun)) {
        let valueUsd: number | null = null;
        let error: string | null = null;
        const { q, tried } = await firstQuote(orderFrom(p.venue), { tokenIn: p.token, tokenOut: USDC, amount: p.amount, wallet: w.address, slippagePct: cfg.tokenSlippagePct, uniswapKey: key });
        if (q) valueUsd = Number(q.amountOut) / 1e6;
        else error = tried.map((t) => `${t.venue}: ${t.reason}`).join("; ");
        const pnlPct = valueUsd === null ? null : Math.round((valueUsd / p.costUsd - 1) * 10_000) / 100;
        p.last = { at: new Date(nowMs).toISOString(), valueUsd, pnlPct, error };
        await state.hashSet(posKey(dryRun), p.token, p);
        const rule = exitRule(p, pnlPct, cfg, nowMs, outside.market(nowMs));
        if (!rule) continue;
        if (p.sellFailedAt && nowMs - Date.parse(p.sellFailedAt) < SELL_RETRY_MS) continue;
        const x = await exitPosition(p.token, rule, { dryRun, valueUsd, pnlPct });
        if (x) out.push(x);
      }
    }
    return out;
  } finally {
    exiting = false;
  }
}

/** Sell one position back to USDC (a rule, or a manual request). */
export async function exitPosition(
  token: string,
  reason: ExitReason,
  o: { dryRun: boolean; valueUsd?: number | null; pnlPct?: number | null }
): Promise<ExitRun | null> {
  const cfg = settings();
  const p = (await state.hashGetAll<Position>(posKey(o.dryRun)))[token.toLowerCase()];
  if (!p) return null;
  const at = new Date();
  const x: ExitRun = {
    kind: "exit",
    id: `${at.toISOString()}-exit-${p.symbol ?? p.token.slice(0, 8)}`,
    at: at.toISOString(),
    day: jstDay(at),
    dryRun: p.dryRun,
    token: p.token,
    symbol: p.symbol,
    reason,
    position: { ...p },
    valueUsd: o.valueUsd ?? p.last?.valueUsd ?? null,
    pnlPct: o.pnlPct ?? p.last?.pnlPct ?? null,
    swap: null,
    proceedsUsd: null,
    gasUsd: null,
    realizedUsd: null,
    notes: [],
    errors: [],
  };
  const deps = swapDeps(cfg, p.dryRun);
  if (typeof deps === "string") {
    x.errors.push(deps);
  } else {
    let amount = BigInt(p.amount);
    if (!p.dryRun) {
      // Never more than the wallet holds.
      const bal = await erc20Balance(cfg.baseRpc, p.token, deps.wallet).catch(() => null);
      if (bal !== null && bal < amount) {
        x.notes.push(`wallet holds ${bal}, position says ${amount}: selling what is held`);
        amount = bal;
      }
    }
    if (amount <= 0n) x.errors.push("nothing to sell");
    else {
      // The position's venue; if it has no route now, the other.
      const sellPlan = { side: "sell" as const, tokenIn: p.token, tokenOut: USDC, amountIn: amount, usd: x.valueUsd ?? p.costUsd };
      const order = orderFrom(p.venue);
      x.swap = await swapVia(order[0], sellPlan, deps);
      if (x.swap.error && !x.swap.circle && /no route|routing|route gives|quote gives|\[KYBER\]|\[UNISWAP\] \/quote/i.test(x.swap.error)) {
        x.notes.push(`${order[0]}: ${x.swap.error.slice(0, 160)}; sold through ${order[1]}`);
        x.swap = await swapVia(order[1], sellPlan, deps);
      }
      x.gasUsd = await gasUsdOf(cfg, x.swap);
      const out = p.dryRun ? x.swap.quote?.amountOut : x.swap.receipt?.ok ? x.swap.receipt.amountOut : undefined;
      if (!x.swap.error && out) {
        x.proceedsUsd = Number(BigInt(out)) / 1e6;
        x.realizedUsd = r6(x.proceedsUsd - p.costUsd);
      } else x.errors.push(`sell failed: ${x.swap.error ?? "nothing received"}`);
    }
  }
  if (x.realizedUsd !== null) {
    await state.hashDel(posKey(p.dryRun), p.token);
    if (!p.dryRun) await state.addDay(x.day, { sells: 1 });
  } else {
    await state.hashSet(posKey(p.dryRun), p.token, { ...p, sellFailedAt: at.toISOString() });
  }
  await state.publish(EXIT_RUNS_KEY, x);
  console.log(`[TRADING] exit ${x.symbol}${x.dryRun ? " (paper)" : ""} ${reason}: ${x.realizedUsd !== null ? `realized $${x.realizedUsd}` : x.errors.join("; ")}`);
  return x;
}

/** Loops (index.ts calls this every minute). The select cycle's last start is in Upstash, so a restart does not run it early. */
let lastExit = 0;
export async function tick(nowMs = Date.now()): Promise<void> {
  const cfg = settings();
  if (nowMs - lastExit >= cfg.exitEveryMs - 5_000) {
    lastExit = nowMs;
    await exitReview(nowMs).catch((e) => console.warn(`[TRADING] exit review: ${err(e)}`));
  }
  if (!cfg.select) return;
  const last = await state.getString("trading:select:last");
  if (last && nowMs - Date.parse(last) < cfg.selectEveryMs - 5_000) return;
  await state.setString("trading:select:last", new Date(nowMs).toISOString(), 7 * 86_400);
  await selectCycle({}).catch((e) => console.warn(`[TRADING] select: ${err(e)}`));
}

export async function selectStatus() {
  const cfg = settings();
  return {
    enabled: cfg.select,
    everyMin: cfg.selectEveryMs / 60_000,
    exitEveryMin: cfg.exitEveryMs / 60_000,
    lastSelectAt: await state.getString("trading:select:last"),
    filters: cfg.filters,
    tokenInfoTop: cfg.tokenInfoTop,
    stocks: cfg.stockTokens,
    venues: ["uniswap", "kyber"],
    caps: { buyMaxUsd: cfg.buyMaxUsd, heldMaxUsd: cfg.heldMaxUsd, maxTokens: cfg.maxTokens, dataPerSelectUsd: cfg.dataPerSelectUsd, dataDailyUsd: cfg.dataDailyUsd, reserveUsdc: cfg.reserveUsdc, slippagePct: cfg.tokenSlippagePct },
    exits: { takeProfitPct: cfg.takeProfitPct, stopLossPct: cfg.stopLossPct, maxHoldH: cfg.maxHoldMs / 3_600_000 },
    stockExits: { takeProfitPct: cfg.stockTakeProfitPct, stopLossPct: cfg.stockStopLossPct, maxHoldTradingDays: cfg.stockMaxHoldDays, onlyStopLossWhileClosed: true },
    usMarket: usMarket(),
    positions: { live: await positions(false), paper: await positions(true) },
    blocked: await blocked(),
  };
}
