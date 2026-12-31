/**
 * V2: Autonomous Trading picks what to trade from CoinGecko's trending pools,
 * the major tokens (by CoinGecko's market cap), tokenized US stocks and Nansen's
 * finds, buys it with USDC and sells it back to USDC by fixed rules. On Base the
 * USDC it is not using waits in Morpho (morpho.ts): the buy's amount is withdrawn
 * and confirmed before the swap, and what is idle goes back after each cycle. The same cycle runs on each chain in TRADING_CHAINS (Base, Solana);
 * what differs per chain is in chains.ts.
 *
 *   selectCycle()   every TRADING_SELECT_EVERY_MIN (180), per chain, and at once
 *                   after a sale on that chain (selectDue):
 *                   trending list (x402) → code filters → sellability (round-trip
 *                   quotes) → token info for the top N (x402) → tokenized stocks
 *                   (x402, US market hours) → Claude picks 0 or 1 → caps → buy
 *   exitReview()    every TRADING_EXIT_EVERY_MIN (5): each position is quoted back
 *                   to USDC and sold, in code (no Claude), by the exit rules
 *   exitPosition()  a manual sell (POST /api/trading/sell)
 *
 * Caps the code enforces, whatever Claude proposes: $50 a buy; $100 of open
 * positions at cost and 4 tokens, Base and Solana counted together; $0.50 of
 * data a day per chain; and each chain's USDC reserve (Base also keeps ETH for
 * gas, Solana SOL for fees and rent). An over-cap proposal is recorded with the
 * reason and not sent. Candidates are quoted round trip at the most this cycle
 * could buy; a smaller amount is quoted again at that amount, and a buy whose
 * round trip was not quoted at the amount sent is not sent.
 *
 * A dry run (the default) buys the data, asks Claude, quotes, signs and builds
 * the swap; nothing is sent. Its positions are paper positions, kept apart and
 * exited by the same rules from quotes.
 *
 * Records: `select_runs` and `exit_runs` (Upstash lists read by aa.x402jp.com;
 * `chain` absent = Base), open positions in `<prefix>:positions:live|paper`.
 */
import Anthropic from "@anthropic-ai/sdk";
import { jstDay, settings, type Settings } from "./config";
import { research, type Bought, type ResearchResult } from "./research";
import { coingeckoBase, coingeckoTrusted, filterPools, parseTrending, poolFromTokenInfo, tokenInfoTarget, trendingTarget, type FilterResult, type Sellability } from "./trending";
import { pick, dataKey, usedEdinet, usedNansen, BASE_PICK, SOLANA_PICK, type Candidate, type CandidateSource, type PickDecision } from "./pick";
import { usable } from "./research";
import { edinetUrls } from "./edinet";
import { hasRows, implausibleNansen, nansenBodies, nansenChain, nansenTarget, netflowPicks, smartMoneyConfig, trackedBuys, trackedFrom, trackedSeen, NANSEN_PRICE, type NansenKind, type TrackedBuy, type TrackedList } from "./nansen";
import { trustedSeller, TRUSTED_REASON } from "./trusted";
import { edinetFree, edinetTarget, edinetTicker, signalDates, signalsFor, EDINET_HOST } from "./edinet";
import type { Target } from "../spbuy/select";
import { asCandidatePool, filterStocks, parseStocks, stocksTarget, STOCK_DECIMALS, type StockFilter, type StockRead } from "./stocks";
import { orderFrom, type Venue } from "./venue";
import { tradingDaysBetween, usMarket, type MarketState } from "./market";
import { toUnits, type SwapRecord } from "./swap";
import { curated, keepLlm, KEEP_S } from "./agent";
import type { EventRun } from "./agent";
import { chainOps, type ChainId, type ChainOps, type Token2022Read } from "./chains";
import type { ProbeClient } from "../probe/types";
import * as holdings from "./holdings";
import * as state from "./state";
import { rankCandidates, type Ranking } from "./rank";
import { CLAUDE_USD_PER_MTOK } from "../store/event-ledger";
import { morphoAfterSelect, morphoAssetsUsd, morphoConfig, withdrawForBuy, type MorphoPlan, type MorphoRun } from "./morpho";

export const SELECT_RUNS_KEY = "select_runs";
export const EXIT_RUNS_KEY = "exit_runs";
/**
 * Live runs only, cut to what the track record reads, kept far longer than the
 * 1000-entry lists above (aa.x402jp.com 運用成績 counts from its start, with no end).
 */
export const PERF_SELECTS_KEY = "perf_selects";
export const PERF_EXITS_KEY = "perf_exits";
const PERF_KEEP = 20_000;

/** A live select run, cut to the fields the track record reads. */
export function perfSelect(r: SelectRun): Partial<SelectRun> {
  const llm = r.decision.llm;
  return {
    kind: "select",
    ...(r.chain ? { chain: r.chain } : {}),
    id: r.id,
    at: r.at,
    day: r.day,
    dryRun: r.dryRun,
    manual: r.manual,
    research: { ...r.research, bought: [], skipped: [] },
    decision: { ...r.decision, usedData: [], unusedData: [], llm: llm ? ({ ...llm, output: null } as typeof llm) : null },
    plan: r.plan,
    swap: r.swap ? ({ side: r.swap.side, venue: r.swap.venue, usd: r.swap.usd, dryRun: r.swap.dryRun, circle: r.swap.circle ?? null, receipt: r.swap.receipt ?? null, error: r.swap.error } as SwapRecord) : null,
    gasUsd: r.gasUsd,
    position: r.position,
    // For the public decision log (/decisions): who was considered, how far the cycle got, Morpho.
    candidates: (r.candidates ?? []).map((c) => ({ token: c.token, symbol: c.symbol, rank: c.rank, info: "", source: c.source, venue: c.venue ?? null, ...(c.nansenDropped?.length ? { nansenDropped: c.nansenDropped } : {}) })),
    funnel: r.funnel ?? funnelOf(r),
    ranking: r.ranking ?? null,
    claude: r.claude ?? null,
    market: r.market,
    morpho: r.morpho ?? null,
    notes: (r.notes ?? []).slice(-4),
    errors: (r.errors ?? []).slice(-3),
  };
}

/** A live exit run, cut to the fields the track record reads. */
export function perfExit(x: ExitRun): Partial<ExitRun> {
  return {
    ...x,
    swap: x.swap ? ({ side: x.swap.side, venue: x.swap.venue, usd: x.swap.usd, dryRun: x.swap.dryRun, circle: x.swap.circle ?? null, receipt: x.swap.receipt ?? null, error: x.swap.error } as SwapRecord) : null,
    notes: [],
  };
}
const posKey = (c: Pick<ChainOps, "prefix">, dryRun: boolean) => `${c.prefix}:positions:${dryRun ? "paper" : "live"}`;
const blockedKey = (c: Pick<ChainOps, "prefix">) => `${c.prefix}:blocked`;
const lastKey = (c: Pick<ChainOps, "prefix">) => `${c.prefix}:select:last`;
/** A failed sell is tried again after this long, not every review. */
const SELL_RETRY_MS = 30 * 60_000;

export interface Position {
  /** Absent on records from before the chain layer: Base. */
  chain?: ChainId;
  token: string;
  symbol: string | null;
  decimals: number | null;
  /** The trending pool it was picked from ("" for a tokenized stock). */
  pool: string;
  source?: CandidateSource;
  /** Bought by a manual request (force), not chosen by Claude. */
  forced?: boolean;
  /** A tokenized stock (exits on the stock rules, by US trading days). */
  stock?: boolean;
  /** Where it was bought, and where it is quoted and sold first. */
  venue?: Venue;
  dryRun: boolean;
  /** Raw token units held (live: received; paper: the quote's output). */
  amount: string;
  /** USDC paid. */
  costUsd: number;
  /** Gas or fees of the buy, USD. */
  gasUsd: number;
  openedAt: string;
  runId: string;
  /** Solana Token-2022 facts at the buy (extensions, pause, issuer powers). */
  token2022?: Token2022Read | null;
  /** The last review: the quote back to USDC. */
  last?: { at: string; valueUsd: number | null; pnlPct: number | null; error?: string | null } | null;
  sellFailedAt?: string | null;
  /** Quotes in a row at or above the profit lock's trigger (reviews without a quote do not count and do not reset it). */
  lockStreak?: number;
  /** When the profit lock was set (never unset), and the gain at that quote. */
  lockedAt?: string | null;
  lockedPct?: number | null;
}

export type ExitReason = "take_profit" | "profit_lock" | "stop_loss" | "expiry" | "manual" | "transfer_fee" | "paused";

export interface SelectRun {
  kind: "select";
  chain?: ChainId;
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
  candidates: Array<{ token: string; symbol: string | null; rank: number; info: string; source?: CandidateSource; venue?: Venue | null; nansen?: string[]; nansenDropped?: Array<{ key: string; field: string; valueUsd: number; capUsd: number; times?: number }>; edinet?: string }>;
  /** Nansen this cycle: the tracking list, netflow, the tracked traders' buys, the tokens added and what became of them. */
  smartMoney?: {
    tracked: { date: string; counts: TrackedList["counts"]; wallets: number; fresh: boolean } | null;
    trackedBuys: TrackedBuy[];
    netflow: Array<{ token: string; symbol: string | null }>;
    added: Array<{ token: string; symbol: string | null; source: CandidateSource; result: string; stock?: boolean }>;
    notes: string[];
  } | null;
  /** Major tokens this cycle: the list ranked by CoinGecko's market cap, and what became of each. */
  majors?: { ranked: Array<{ rank: number; token: string; symbol: string; marketCapUsd: number | null; volume24hUsd: number | null }>; results: Array<{ token: string; symbol: string; result: string }> } | null;
  /** Tokenized stocks read this cycle. */
  stocks?: { seen: StockRead[]; passed: number; dropped: StockFilter["dropped"] } | null;
  /** The US market when the cycle ran (stocks are bought only while it is open). */
  market?: MarketState;
  decision: Omit<PickDecision, "llm"> & { llm: Awaited<ReturnType<typeof keepLlm>>; usedNansen?: boolean; usedEdinet?: boolean };
  /** EDINET402: the SEC filings bought (or found absent) per tokenized-stock candidate, and the off-hours signals read. */
  edinet?: { companies: Array<{ symbol: string | null; ticker: string; result: string; tx: string | null }>; signals: Array<{ date: string; result: string; tx: string | null }>; notes: string[] } | null;
  plan: { token: string; symbol: string | null; usd: number; refused: string | null; forced: boolean; quotedUsd?: number | null } | null;
  /** Room under the caps when the cycle started (both chains' positions counted). */
  room?: { heldCostUsd: number; heldCount: number; heldMaxUsd: number; buyMaxUsd: number; maxTokens: number; maxBuyNowUsd: number | null } | null;
  wallets: { x402: string | null; swap: string | null };
  reserve: { usdcAtStart: number | null; reserveUsdc: number; nativeAtStart?: number | null; reserveNative?: { symbol: string; amount: number } | null; /** Base: USDC in Morpho when the cycle started (counts toward what can be bought). */ morphoAtStart?: number | null };
  /** Base, live: Morpho this cycle — the withdrawal before the buy, and the deposit (or top-up) after the cycle. */
  morpho?: { beforeBuy: { id: string; ok: boolean; amountUsd: number; txs: Array<string | null>; note: string } | null; after: { plan: MorphoPlan; run: { id: string; ok: boolean; action: string; amountUsd: number; txs: Array<string | null>; error: string | null } | null } | null } | null;
  /** Token-2022 facts of the token bought (Solana). */
  token2022?: Token2022Read | null;
  swap: SwapRecord | null;
  /** Gas or fees of the buy in USD (live: the chain's receipt; paper: the quote's estimate). */
  gasUsd: number | null;
  position: Position | null;
  /** How far the cycle got and how many were left at each step (for the public decision log). */
  funnel?: Funnel;
  /** The candidates given to Claude and those left out (over the limit, or the same as a held position), with the values they were ranked by. */
  ranking?: Ranking | null;
  /** Claude this cycle: tokens in and out (both calls when the answer was sent back) and their cost. */
  claude?: { calls: number; inputTokens: number; outputTokens: number; costUsd: number | null; fields?: string; linesShown?: number; valuesHidden?: number; retry?: { claims: number[]; ids: number } | null } | null;
  notes: string[];
  errors: string[];
}

export interface Funnel {
  /** "claude" when Claude was asked; otherwise the step it stopped at, in words. */
  stage: string;
  claude: boolean;
  trending: number | null;
  filtersPassed: number | null;
  majorsRanked: number | null;
  stocksSeen: number | null;
  stocksPassed: number | null;
  nansenAdded: number | null;
  roundTrips: number;
  roundTripsPassed: number;
  candidates: number;
  /** Tokens looked at (trending list, major tokens, stocks, Nansen's), candidates after the filters, and given to Claude. */
  seen?: number;
  passed?: number;
  given?: number;
}

/** The funnel of a cycle, from what its record holds. */
export function funnelOf(r: Pick<SelectRun, "trending" | "filters" | "majors" | "stocks" | "smartMoney" | "sellability" | "candidates" | "decision" | "notes"> & { ranking?: Ranking | null }): Funnel {
  const claude = !!r.decision?.llm;
  const stop = [...(r.notes ?? [])].reverse().find((n) => !/^CoinGecko purchases|^Morpho:|^trending tokens off/.test(n)) ?? "";
  return {
    stage: claude ? "claude" : stop.slice(0, 240) || "stopped before Claude",
    claude,
    trending: r.trending ? r.trending.length : null,
    filtersPassed: r.filters ? r.filters.passed : null,
    majorsRanked: r.majors ? r.majors.ranked.length : null,
    stocksSeen: r.stocks ? r.stocks.seen.length : null,
    stocksPassed: r.stocks ? r.stocks.passed : null,
    nansenAdded: r.smartMoney ? r.smartMoney.added.filter((a) => a.result === "candidate").length : null,
    roundTrips: (r.sellability ?? []).length,
    roundTripsPassed: (r.sellability ?? []).filter((s) => s.ok).length,
    candidates: (r.candidates ?? []).length,
    seen: (r.trending?.length ?? 0) + (r.majors?.ranked.length ?? 0) + (r.stocks?.seen.length ?? 0) + (r.smartMoney?.added.length ?? 0),
    passed: r.ranking ? r.ranking.passed : (r.candidates ?? []).length,
    given: r.ranking ? r.ranking.given.length : (r.candidates ?? []).length,
  };
}

export interface ExitRun {
  kind: "exit";
  chain?: ChainId;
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

/** What the cycle reaches outside for; replaced in tests. */
const outside = {
  research,
  /** The chain's x402 client (tests replace it). */
  x402Client: (capUsd: number, chain: ChainOps): ProbeClient | null => chain.x402Client(capUsd),
  claude: (apiKey: string): Pick<Anthropic, "beta"> => new Anthropic({ apiKey }),
  market: (ms: number): MarketState => usMarket(ms),
  chain: (id: ChainId, cfg: Settings): ChainOps => chainOps(id, cfg),
  /** EDINET402's unpaid answer (404 and empty signals are free). */
  edinetFree: (url: string) => edinetFree(url),
  /** Morpho (Base, live only): the position, the deposit after a cycle, the withdrawal before a buy. */
  morphoAssets: (cfg: Settings) => morphoAssetsUsd(cfg),
  morphoAfterSelect: (o: Parameters<typeof morphoAfterSelect>[0]) => morphoAfterSelect(o),
  withdrawForBuy: (usd: number, runId: string, symbol: string | null, cfg: Settings) => withdrawForBuy(usd, runId, symbol, cfg),
  /** One tiny call to see whether Claude answers again (after a billing or key error). */
  claudeProbe: async (apiKey: string, model: string): Promise<{ ok: boolean; error: string | null }> => {
    try {
      await new Anthropic({ apiKey }).messages.create({ model, max_tokens: 1, messages: [{ role: "user", content: "ok" }] });
      return { ok: true, error: null };
    } catch (e) {
      return { ok: false, error: err(e) };
    }
  },
};

/**
 * Claude down for a reason another try will not fix (no credit, a bad key):
 * remembered so the next cycles buy no data until a tiny call answers again.
 */
const LLM_DOWN_KEY = "trading:llm:down";
export const LLM_DOWN_RE = /credit balance is too low|billing|invalid x-api-key|authentication_error|permission_error|\b401\b|\b403\b/i;
export function setSelectDepsForTest(d: Partial<typeof outside>): void {
  Object.assign(outside, d);
}

const ops = (id: ChainId = "base") => outside.chain(id, settings());

/** Open positions as Upstash has them; throws when it does not answer, so nothing is bought on an old copy. */
export async function positions(dryRun: boolean, chain: ChainId = "base"): Promise<Position[]> {
  const got = await positionsOrCopy(dryRun, chain);
  if (got.from === "copy") throw new Error("the positions cannot be read now");
  return got.list;
}
/** The same for selling and showing: the copy while Upstash does not answer. */
async function positionsOrCopy(dryRun: boolean, chain: ChainId): Promise<{ list: Position[]; from: "store" | "copy" }> {
  const { rows, from } = await holdings.read<Position>(posKey(ops(chain), dryRun));
  return { from, list: Object.values(rows).map((p) => ({ ...p, chain: p.chain ?? chain })).sort((a, b) => (a.openedAt < b.openedAt ? -1 : 1)) };
}
/** Open positions on every chain that runs (and `also`), the caps' one pool. */
export async function positionsAll(dryRun: boolean, also?: ChainId): Promise<Position[]> {
  const ids = new Set<ChainId>([...settings().chains, ...(also ? [also] : [])]);
  const out: Position[] = [];
  for (const id of ids) out.push(...(await positions(dryRun, id)));
  return out;
}

/** One buy at a time across chains, so two cycles cannot both spend the same room. */
let buyQueue: Promise<unknown> = Promise.resolve();
function withBuyLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = buyQueue.then(fn, fn);
  buyQueue = run.catch(() => undefined);
  return run;
}

const floorCents = (n: number) => Math.floor(n * 100 + 1e-6) / 100;

export const blocked = (chain: ChainId = "base") => state.hashGetAll<{ at: string; reason: string }>(blockedKey(ops(chain)));

export interface SelectOptions {
  chain?: ChainId;
  manual?: boolean;
  /** Force a dry run; a request can never force a live one. */
  dryRun?: boolean;
  /** Lower the per-buy cap for this cycle (never raise it). */
  maxBuyUsd?: number;
  /**
   * Skip Claude and buy this token for this amount (a manual operator test). A
   * token outside the candidates must still pass the round-trip check, the
   * caps, the reserve and, for a tokenized stock, the US market hours.
   */
  force?: { token: string; usd: number; symbol?: string } | null;
  /** Why it runs before its three hours are up; goes into the record. */
  early?: string | null;
  /** Called with each answer the cycle bought (in memory only; the record keeps summaries). */
  onBought?: (b: Bought[]) => void;
}

/** What a scheduled live cycle leaves for the paper strategies (paper/engine.ts): its record and the answers it bought. */
export interface AfterSelect {
  chain: ChainId;
  /** Null when the cycle threw or another one was running. */
  run: SelectRun | null;
  bought: Bought[];
}
/** Work that follows the live work and never holds it up: not awaited, and an error in it stops here. */
let after: { select?: (a: AfterSelect) => Promise<void>; review?: (nowMs: number) => Promise<void> } = {};
export function setAfterLive(h: typeof after): void {
  after = h;
}
const follow = (name: string, f: () => Promise<void> | undefined) => {
  try {
    void Promise.resolve(f()).catch((e) => console.warn(`[TRADING] after ${name}: ${err(e)}`));
  } catch (e) {
    console.warn(`[TRADING] after ${name}: ${err(e)}`);
  }
};
/** Whether a live cycle or exit review is running now. */
export const liveBusy = () => exiting || selecting.size > 0;

const selecting = new Set<ChainId>();

export async function selectCycle(opts: SelectOptions = {}): Promise<SelectRun | null> {
  const id = opts.chain ?? "base";
  if (selecting.has(id)) return null;
  selecting.add(id);
  try {
    if (!(await holdings.ready())) throw new Error("the positions cannot be read or written now: no buys");
    return await runSelect(ops(id), opts);
  } finally {
    selecting.delete(id);
  }
}

async function runSelect(chain: ChainOps, opts: SelectOptions): Promise<SelectRun> {
  const cfg = settings();
  const at = new Date();
  const day = jstDay(at);
  // Each chain's own switch (Solana: TRADING_SOL_DRY_RUN, else TRADING_DRY_RUN); a request can only force a dry run.
  const dryRun = (chain.id === "solana" ? cfg.solana.dryRun : cfg.dryRun) || opts.dryRun === true;
  const buyMax = opts.maxBuyUsd && opts.maxBuyUsd > 0 ? Math.min(cfg.buyMaxUsd, opts.maxBuyUsd) : cfg.buyMaxUsd;
  const w = chain.wallet();
  const isBase = chain.id === "base";
  const r: SelectRun = {
    kind: "select",
    ...(isBase ? {} : { chain: chain.id }),
    id: `${at.toISOString()}-select${isBase ? "" : `-${chain.id}`}`,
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
    reserve: { usdcAtStart: null, reserveUsdc: chain.reserveUsdc, ...(chain.reserveNative ? { nativeAtStart: null, reserveNative: chain.reserveNative } : {}) },
    swap: null,
    gasUsd: null,
    position: null,
    notes: [],
    errors: [],
  };
  const finish = async () => {
    r.research.bySellerUsd = bySeller(r.research.bought);
    r.funnel = funnelOf(r);
    // Base, live: what is idle goes to Morpho (or a shortfall comes back), after the cycle.
    if (isBase && !dryRun) {
      try {
        const left = await state.getDay(day, chain.prefix);
        const heldNow = (await positionsAll(false, chain.id)).reduce((a, p) => a + p.costUsd, 0);
        const m = await outside.morphoAfterSelect({ runId: r.id, dataLeftUsd: Math.max(0, cfg.dataDailyUsd - left.data_usd), nextBuyUsd: Math.min(cfg.buyMaxUsd, Math.max(0, cfg.heldMaxUsd - heldNow)), cfg });
        if (m) {
          r.morpho = { beforeBuy: r.morpho?.beforeBuy ?? null, after: { plan: m.plan, run: m.run ? brief(m.run) : null } };
          r.notes.push(`Morpho: ${m.run ? `${m.run.action} $${m.run.amountUsd.toFixed(2)} ${m.run.ok ? "confirmed" : `not done (${m.run.check.reason ?? m.run.error})`}` : `nothing moved — ${m.plan.reason}`}`);
        }
      } catch (e) {
        r.errors.push(`Morpho after the select: ${err(e)}`);
      }
    }
    await state.setString(`trading:run:${r.id}`, JSON.stringify(r), KEEP_S).catch((e) => console.warn(`[TRADING] run ${r.id}: ${err(e)}`));
    if (r.position && !r.dryRun) await holdings.write({ fn: "publish", list: SELECT_RUNS_KEY, value: r }, { fn: "publish", list: PERF_SELECTS_KEY, value: perfSelect(r), keep: PERF_KEEP });
    else {
      await state.publish(SELECT_RUNS_KEY, r);
      if (!r.dryRun) await state.publish(PERF_SELECTS_KEY, perfSelect(r), PERF_KEEP);
    }
    console.log(`[TRADING] ${chain.label} select ${r.id}${r.dryRun ? " (dry)" : ""}: ${r.decision.action}${r.decision.symbol ? ` ${r.decision.symbol} $${r.decision.sizeUsd}` : ""}${r.swap ? ` swap ${r.swap.error ?? r.swap.circle?.txHash ?? "built"}` : ""} — ${r.notes.at(-1) ?? ""}`);
    return r;
  };
  if (opts.early) r.notes.push(opts.early);
  await state.addDay(day, { selects: 1 }, chain.prefix);

  // 0. Room to buy (positions on every chain count against one total): otherwise no data is bought this cycle.
  const held = await positions(dryRun, chain.id);
  const heldAll = await positionsAll(dryRun, chain.id);
  const heldCost = heldAll.reduce((a, p) => a + p.costUsd, 0);
  r.room = { heldCostUsd: r6(heldCost), heldCount: heldAll.length, heldMaxUsd: cfg.heldMaxUsd, buyMaxUsd: buyMax, maxTokens: cfg.maxTokens, maxBuyNowUsd: null };
  if (heldAll.length >= cfg.maxTokens) {
    r.notes.push(`${heldAll.length} tokens held across chains (max ${cfg.maxTokens}): nothing bought this cycle, no data bought`);
    return finish();
  }
  if (heldCost > cfg.heldMaxUsd - 0.5 + 1e-9) {
    r.notes.push(`$${heldCost.toFixed(2)} held at cost across chains (max $${cfg.heldMaxUsd}): nothing bought this cycle, no data bought`);
    return finish();
  }
  r.reserve.usdcAtStart = w ? await chain.usdcBalance() : null;
  if (chain.reserveNative) r.reserve.nativeAtStart = w ? await chain.nativeBalance() : null;
  // Base, live: USDC waiting in Morpho counts toward a buy (it is withdrawn first); the data is paid from the wallet.
  const inMorpho = isBase && !dryRun && w ? await outside.morphoAssets(cfg).catch(() => null) : null;
  if (isBase && !dryRun) r.reserve.morphoAtStart = inMorpho;
  const aboveReserve = r.reserve.usdcAtStart === null ? 0 : Math.max(0, r.reserve.usdcAtStart - chain.reserveUsdc);
  const aboveReserveAll = aboveReserve + (inMorpho ?? 0);
  const today = await state.getDay(day, chain.prefix);
  const dailyLeft = Math.max(0, Math.min(cfg.dataDailyUsd - today.data_usd, aboveReserve));
  const budget = Math.min(cfg.dataPerSelectUsd, dailyLeft);
  // The least a cycle needs: CoinGecko's trending list and a token's info ($0.05 kept as before Nansen).
  const minData = Math.min(cfg.dataPerSelectUsd, 0.05);
  if (r.reserve.usdcAtStart !== null && aboveReserve < minData) {
    r.notes.push(`data not bought: USDC ${r.reserve.usdcAtStart.toFixed(2)} leaves less than $${minData} above the $${chain.reserveUsdc} reserve`);
    return finish();
  }
  // The most this cycle could buy: the per-buy cap, the room under the total, the USDC above the reserve after the data.
  const maxBuyNow = floorCents(Math.min(buyMax, cfg.heldMaxUsd - heldCost, r.reserve.usdcAtStart === null ? buyMax : aboveReserveAll - budget));
  r.room.maxBuyNowUsd = maxBuyNow;
  if (!opts.force && maxBuyNow < 0.5) {
    r.notes.push(`at most $${Math.max(0, maxBuyNow).toFixed(2)} could be bought (per buy $${buyMax}, room $${(cfg.heldMaxUsd - heldCost).toFixed(2)}, USDC above the reserve $${aboveReserveAll.toFixed(2)}${inMorpho ? `, $${inMorpho.toFixed(2)} of it in Morpho` : ""}): no data bought`);
    return finish();
  }
  if (chain.reserveNative && r.reserve.nativeAtStart != null && r.reserve.nativeAtStart < chain.reserveNative.amount - 1e-12) {
    r.notes.push(`${chain.reserveNative.symbol} ${r.reserve.nativeAtStart.toFixed(6)} is below the ${chain.reserveNative.amount} ${chain.reserveNative.symbol} kept for fees: nothing could be bought, no data bought`);
    return finish();
  }
  // Only tokenized stocks wait for the US market. With trending and major tokens both off, nothing
  // else is a candidate, so while it is closed no data is bought; open positions are still reviewed every 5 minutes.
  const market = outside.market(at.getTime());
  r.market = market;
  if (!cfg.trending && !cfg.majors && !market.open && !opts.force) {
    r.notes.push(`US market closed (${market.reason}): tokenized stocks only (trending and major tokens off), so no data bought this cycle`);
    return finish();
  }
  // Claude failed last time for a reason a retry will not fix: no data is bought until it answers again.
  if (!opts.force && env().ANTHROPIC_API_KEY) {
    const down = await state.getString(LLM_DOWN_KEY);
    if (down) {
      const probe = await outside.claudeProbe(env().ANTHROPIC_API_KEY!, cfg.llmModel);
      if (!probe.ok) {
        r.notes.push(`Claude unavailable (${(probe.error ?? down).slice(0, 200)}): no data bought this cycle`);
        await state.setString(LLM_DOWN_KEY, probe.error ?? down, 7 * 86_400);
        return finish();
      }
      await state.setString(LLM_DOWN_KEY, "", 1);
      r.notes.push("Claude answers again: data bought as usual");
    }
  }
  const client = outside.x402Client(budget, chain);
  if (!client) {
    r.notes.push(`${chain.label} wallet or Circle credentials not configured: data not paid`);
    return finish();
  }

  // 1. The trending list. CoinGecko is a trusted seller (config/trusted-sellers.json): bought
  //    without Seller Probe's verdict; if it is taken off the list, Seller Probe's verdict decides.
  let cg: Target | null = coingeckoTrusted();
  if (cg) r.notes.push(`CoinGecko purchases: ${TRUSTED_REASON} (config/trusted-sellers.json)`);
  else {
    const src = await curated().catch((e) => {
      r.errors.push(`Seller Probe: ${err(e)}`);
      return null;
    });
    cg = src ? coingeckoBase(src.items, src.catalog, at) : null;
    if (!cg) {
      r.notes.push("Seller Probe lists no CoinGecko onchain endpoint as described today: no data bought");
      return finish();
    }
    r.notes.push(`CoinGecko purchases rest on Seller Probe's verdict for ${new URL(cg.url).pathname.replace("/api/v3/x402", "")} (${cg.reason.probeVerdict}, ${cg.reason.probeDate})`);
  }
  const base = chain.dataTarget(cg);
  const spent = { usd: 0 };
  const buy = async (list: Array<{ key: string; target: ReturnType<typeof trendingTarget> }>, payWith: ProbeClient = client, atMostUsd = Infinity): Promise<ResearchResult> => {
    const res = await outside.research(list, { client: payWith, perTriggerUsd: Math.min(budget - spent.usd, atMostUsd), dailyLeftUsd: dailyLeft - spent.usd, path: "trending-select" });
    spent.usd += res.spentUsd + res.pendingUsd;
    r.research.spentUsd = r6(r.research.spentUsd + res.spentUsd);
    r.research.pendingUsd = r6(r.research.pendingUsd + res.pendingUsd);
    r.research.skipped.push(...res.skipped);
    r.research.considered += list.length;
    for (const b of res.bought) r.research.bought.push(summarize(b));
    opts.onBought?.(res.bought);
    await state.addDay(day, { data_usd: res.spentUsd + res.pendingUsd }, chain.prefix);
    return res;
  };
  const blockedNow = new Set(Object.keys(await state.hashGetAll(blockedKey(chain))));
  const heldSet = new Set(held.map((p) => p.token));
  const cands: Candidate[] = [];

  // 1–4a. Trending (TRADING_TRENDING; off since 2026-12-22): list → code filters → sellability (top N) → token info.
  if (!cfg.trending) r.notes.push("trending tokens off (TRADING_TRENDING)");
  else {
  const tr = await buy([{ key: "trending", target: trendingTarget(base, chain.network) }]);
  const trending = tr.bought[0];
  if (!trending || !usable(trending)) {
    r.notes.push(`trending list not usable: ${trending ? `${trending.record.verdict} — ${trending.record.verdict_reason.slice(0, 160)}` : tr.skipped[0]?.reason ?? "not bought"}`);
  } else {
    const pools = parseTrending(trending.json, at, chain.network);
    r.trending = pools.map((p) => ({ rank: p.rank, pool: p.address, name: p.name, dex: p.dex, token: p.base.address, symbol: p.base.symbol, quote: p.quote.symbol, reserveUsd: p.reserveUsd, volume24hUsd: p.volume24hUsd, ageH: p.ageH === null ? null : Math.round(p.ageH * 10) / 10, susReports: p.susReports, h1Pct: p.priceChangePct.h1 ?? null, h24Pct: p.priceChangePct.h24 ?? null }));
    await chain.prepare?.();
    const f = filterPools(pools, cfg.filters, { held: heldSet, blocked: blockedNow, marketOpen: market.open, isStock: (t) => chain.isStock(t), stocksAllowed: chain.stocksAllowed, network: chain.network, quotes: chain.quotes });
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
        const s = await chain.sellability(p.base, maxBuyNow);
        r.sellability.push(s);
        if (s.ok) ok.push({ pool: p, sell: s });
      }
      if (!ok.length) r.notes.push(`none of ${f.passed.length} filtered trending tokens passed the sellability check`);
      else {
        const info = await buy(ok.map((c) => ({ key: dataKey.info({ pool: c.pool } as Candidate), target: tokenInfoTarget(base, c.pool.base.address, chain.network) })));
        for (const c of ok) {
          const b = info.bought.find((x) => x.key === dataKey.info({ pool: c.pool } as Candidate)) ?? null;
          const state_ = b ? b.record.verdict : info.skipped.find((s) => s.key === dataKey.info({ pool: c.pool } as Candidate))?.reason ?? "not bought";
          r.candidates.push({ token: c.pool.base.address, symbol: c.pool.base.symbol, rank: c.pool.rank, info: state_, source: "trending", venue: c.sell.venue });
          if (b && usable(b)) cands.push({ pool: c.pool, sell: c.sell, info: b, source: "trending", listed: trending });
        }
      }
    }
  }
  }

  // 4a''. Major tokens (TRADING_MAJORS): ranked by CoinGecko's market cap; the top few get token info,
  //       the same filters (liquidity, volume, pool age, stablecoins, reports) and the round trip.
  if (cfg.majors && cfg.majorTop > 0 && cfg.majorTokens[chain.id]?.length) {
    if (!w) r.notes.push("wallet not configured: major tokens not checked");
    else await majorCandidates({ chain, r, at, buy, cg: base, cands, heldSet, blockedNow, maxBuyNow, market, cfg });
  }

  // 4a'. Nansen (a trusted seller): the tracked traders' buys and Smart Money netflow add
  //       candidates, which go through the same filters and round trip.
  const sm = smartMoneyConfig();
  const nansenOn = sm.enabled && !!trustedSeller("api.nansen.ai") && !!w;
  const nansenSpent = { usd: 0 };
  /** A Nansen purchase, only while the day's data left after it stays above the floor for its kind (CoinGecko is kept for last). */
  const buyNansen = async (kind: NansenKind, list: Array<{ key: string; target: Target | null }>): Promise<ResearchResult | null> => {
    const ok = list.filter((x): x is { key: string; target: Target } => !!x.target);
    if (!ok.length) return null;
    const cost = ok.reduce((a, x) => a + x.target.priceUsd, 0);
    const floor = sm.budget.keepForCoinGeckoUsd + (sm.budget.floorUsd[kind] ?? 0);
    const leftAfter = dailyLeft - spent.usd - cost;
    if (leftAfter < floor - 1e-9) {
      r.smartMoney!.notes.push(`${kind} not bought: $${(dailyLeft - spent.usd).toFixed(3)} of today's data budget left, $${floor.toFixed(2)} kept (CoinGecko first)`);
      return null;
    }
    const res = await buy(ok);
    nansenSpent.usd += res.spentUsd + res.pendingUsd;
    return res;
  };
  if (nansenOn) r.smartMoney = { tracked: null, trackedBuys: [], netflow: [], added: [], notes: [] };
  if (nansenOn && (sm.trackedTraders.enabled !== false || sm.netflow.enabled !== false)) {
    await smartMoneyCandidates({ chain, r, sm, at, day, payer: w!.address, buyNansen, buy, cg: base, cands, heldSet, blockedNow, maxBuyNow, market, cfg });
  }

  // 4b. Tokenized stocks: one call for all of them → liquidity and volume floors → sellability.
  let stocksData: Bought | null = null;
  const stockList = await chain.stocks().catch((e) => ({ tokens: [] as Array<{ address: string; symbol: string }>, note: `stock list: ${err(e)}` }));
  if (stockList.note) r.notes.push(`stocks not considered: ${stockList.note}`);
  else if (!market.open) r.notes.push(`stocks not considered: ${market.reason}`);
  if (stockList.tokens.length && market.open) {
    const st = await buy([{ key: "stocks", target: stocksTarget(base, stockList.tokens.map((t) => t.address), chain.network) }]);
    const b = st.bought[0];
    if (!b || !usable(b)) {
      r.notes.push(`stock data not usable: ${b ? `${b.record.verdict} — ${b.record.verdict_reason.slice(0, 160)}` : st.skipped[0]?.reason ?? "not bought"}`);
    } else {
      stocksData = b;
      const reads = parseStocks(b.json, stockList.tokens, chain.network);
      const sf = filterStocks(reads, cfg.filters, { held: heldSet, blocked: blockedNow, taken: new Set(cands.map((c) => c.pool.base.address)) });
      r.stocks = { seen: reads, passed: sf.passed.length, dropped: sf.dropped };
      for (const s of w ? sf.passed : []) {
        const p = asCandidatePool(s, chain.usdc, isBase ? STOCK_DECIMALS : null, isBase ? "base.org/stocks" : "xStocks");
        const sell = await chain.sellability(p.base, maxBuyNow);
        r.sellability.push(sell);
        if (!sell.ok) continue;
        r.candidates.push({ token: s.address, symbol: s.symbol, rank: 0, info: "stocks", source: "stocks", venue: sell.venue });
        cands.push({ pool: p, sell, info: null, source: "stocks" });
      }
    }
  }
  // A manual force of a token outside the candidates: the round-trip check, then the caps below.
  if (opts.force && w && !cands.some((c) => c.pool.base.address === chain.norm(opts.force!.token))) {
    const ref = { address: chain.norm(opts.force.token), symbol: opts.force.symbol ?? null, name: null, decimals: null };
    await chain.prepare?.();
    if (chain.isStock(ref) && !chain.stocksAllowed) r.notes.push("forced token is a tokenized stock, and tokenized stocks are off on this chain: not bought");
    else if (chain.isStock(ref) && !market.open) r.notes.push(`forced token is a tokenized stock and ${market.reason}: not bought`);
    else if (blockedNow.has(ref.address) || heldSet.has(ref.address)) r.notes.push("forced token is blocked or already held: not bought");
    else {
      const sell = await chain.sellability(ref, opts.force.usd);
      r.sellability.push(sell);
      if (sell.ok) {
        const pool = asCandidatePool({ address: ref.address, symbol: ref.symbol ?? ref.address.slice(0, 6), priceUsd: null, marketCapUsd: null, volume24hUsd: null, change24hPct: null, reserveUsd: null }, chain.usdc, null, "manual");
        cands.push({ pool, sell, info: null, source: "manual" });
        r.candidates.push({ token: ref.address, symbol: ref.symbol, rank: 0, info: "manual", source: "manual", venue: sell.venue });
        r.notes.push("forced token outside the candidates: checked for sellability only (manual operator test)");
      } else r.notes.push(`forced token failed the round-trip check: ${sell.reason.slice(0, 160)}`);
    }
  }
  if (!cands.length || !w) {
    r.notes.push(w ? "no candidate left after the filters, the sellability check and Seller Probe's checks: nothing to decide on" : "wallet not configured: sellability not checked");
    return finish();
  }

  // 4c. At most TRADING_CLAUDE_MAX_CANDIDATES go to Claude, chosen in code (rank.ts); Nansen and
  //     EDINET402 below are bought only for them.
  if (!opts.force) {
    const rk = rankCandidates(cands, { max: cfg.claudeMaxCandidates, chain: chain.id, held: heldAll.map((p) => ({ token: p.token, symbol: p.symbol, stock: p.stock })), sold: dryRun ? [] : await justSold(at.getTime(), cfg.selectEveryMs / 2), isStock: (c) => c.source === "stocks" || chain.isStock(c.pool.base), surgePct: cfg.surgeDeprioritizePct });
    r.ranking = rk.ranking;
    cands.splice(0, cands.length, ...rk.chosen);
    r.candidates = rk.chosen.map((c) => r.candidates.find((x) => x.token === c.pool.base.address)).filter((x): x is SelectRun["candidates"][number] => !!x);
    if (rk.ranking.cut.length || rk.ranking.held.length) r.notes.push(`${rk.chosen.length} of ${rk.ranking.passed} candidates given to Claude (limit ${rk.ranking.max}${rk.ranking.held.length ? `; ${rk.ranking.held.length} the same as a held position or one just sold` : ""})`);
    if (!cands.length) {
      r.notes.push("every candidate is the same as a position held or one just sold: nothing to decide on");
      return finish();
    }
  }

  // 4d. Nansen per candidate (who-bought-sold, flow-intelligence); a token Nansen does not cover is decided without it.
  //     Tokens that are not stocks come first: a buy must cite a value that is not a price, and
  //     for them Nansen is the only such value (a stock has EDINET402's filings).
  if (nansenOn && !opts.force) {
    const net = nansenChain(chain.id);
    const isStockCand = (x: Candidate) => x.source === "stocks" || chain.isStock(x.pool.base);
    for (const c of [...cands.filter((x) => !isStockCand(x)), ...cands.filter(isStockCand)].slice(0, sm.perCandidate.max)) {
      const t = c.pool.base.address;
      const got: Array<{ key: string; bought: Bought }> = [];
      for (const [kind, body] of [
        ["who_bought_sold", nansenBodies.whoBoughtSold(net, t, sm.perCandidate.whoBoughtSoldPerPage)],
        ["flow_intelligence", nansenBodies.flow(net, t, sm.perCandidate.flowTimeframe)],
      ] as Array<[NansenKind, Record<string, unknown>]>) {
        const key = dataKey.nansen(kind, c);
        const res = await buyNansen(kind, [{ key, target: nansenTarget(kind, body, { network: chain.dataTarget(cg).network, payer: w.address }) }]);
        const b = res?.bought[0];
        if (b && usable(b) && hasRows(b.json)) got.push({ key, bought: b });
        else if (b) r.smartMoney!.notes.push(`${key}: no Nansen data (${b.record.verdict}${b.record.http_status ? `, HTTP ${b.record.http_status}` : ""}) — decided without it`);
      }
      // A figure that cannot be right next to the token's market cap (FDV without one; a day's gross
      // volume may be up to 10 times it) is not given to Claude: it is kept and stored as bought, and the decision log says why it was left out.
      const cap = c.pool.marketCapUsd ?? c.pool.fdvUsd ?? null;
      const dropped: NonNullable<SelectRun["candidates"][number]["nansenDropped"]> = [];
      for (const g of [...got]) {
        const bad = implausibleNansen(g.bought.json, cap);
        if (!bad) continue;
        got.splice(got.indexOf(g), 1);
        dropped.push({ key: g.key, ...bad });
        r.smartMoney!.notes.push(`${g.key}: ${bad.field} $${Math.round(bad.valueUsd)} is above ${bad.times ? `${bad.times} times ` : ""}the token's market cap $${Math.round(bad.capUsd)} — not given to Claude`);
      }
      const rc = r.candidates.find((x) => x.token === t);
      if (rc && dropped.length) rc.nansenDropped = dropped;
      if (got.length) {
        c.nansen = got;
        if (rc) rc.nansen = got.map((g) => g.key);
      }
    }
  }

  // 4e. EDINET402 (our own seller, on the allowlist): each tokenized stock's SEC filings and the
  //     off-hours signals since the last trading day, paid from the Solana wallet.
  if (!opts.force && trustedSeller(EDINET_HOST)) {
    const stocks = cands.filter((c) => c.source === "stocks" || chain.isStock(c.pool.base));
    if (stocks.length) {
      const sol = chain.id === "solana" ? chain : outside.chain("solana", cfg);
      const solClient = chain.id === "solana" ? client : outside.x402Client(budget, sol);
      r.edinet = { companies: [], signals: [], notes: [] };
      // EDINET402 has its own floor on the Solana wallet ($1, TRADING_EDINET_RESERVE_USDC), not Solana's
      // reserve: it takes Solana USDC only, and Base's tokenized stocks are decided on its filings.
      const solUsdc = solClient ? await sol.usdcBalance() : null;
      const edinetUsd = solUsdc === null ? Infinity : Math.max(0, solUsdc - cfg.edinetReserveUsdc);
      let edinetSpent = 0;
      if (solUsdc !== null && edinetUsd < 0.005 - 1e-9) r.edinet.notes.push(`Solana holds USDC ${solUsdc.toFixed(2)}: EDINET402 is not bought below $${cfg.edinetReserveUsdc}`);
      if (!solClient) r.edinet.notes.push("Solana wallet not configured: EDINET402 not bought");
      else
        await edinetForCandidates({
          chain, r, at, stocks,
          buy: async (list) => {
            const res = await buy(list, solClient, edinetUsd - edinetSpent);
            edinetSpent += res.spentUsd + res.pendingUsd;
            return res;
          },
        });
    }
  }

  // 5. Claude picks 0 or 1 (or the request forces one).
  const usdcAvail = r.reserve.usdcAtStart === null ? null : Math.max(0, r.reserve.usdcAtStart + (inMorpho ?? 0) - chain.reserveUsdc - spent.usd);
  let d: PickDecision;
  if (opts.force) {
    const c = cands.find((x) => x.pool.base.address === chain.norm(opts.force!.token));
    d = c
      ? { action: "buy", token: c.pool.base.address, symbol: c.pool.base.symbol, sizeUsd: opts.force.usd, reason: "forced by a manual request", usedData: [], unusedData: [], llm: null }
      : { action: "none", token: null, symbol: null, sizeUsd: 0, reason: `forced token ${opts.force.token} is not among the candidates`, usedData: [], unusedData: [], llm: null };
  } else if (!env().ANTHROPIC_API_KEY) {
    d = { action: "none", token: null, symbol: null, sizeUsd: 0, reason: "ANTHROPIC_API_KEY not configured: no decision", usedData: [], unusedData: [], llm: null };
  } else {
    d = await pick(
      cands,
      { buyMaxUsd: buyMax, heldMaxUsd: cfg.heldMaxUsd, heldCostUsd: heldCost, maxTokens: cfg.maxTokens, heldCount: heldAll.length, usdcAvailable: usdcAvail, maxBuyNowUsd: maxBuyNow, heldScope: cfg.chains.length > 1 ? "Base and Solana together" : chain.label, takeProfitPct: cfg.takeProfitPct, stopLossPct: cfg.stopLossPct, lock: { triggerPct: cfg.lockTriggerPct, floorPct: cfg.lockFloorPct }, maxHoldH: cfg.maxHoldMs / 3_600_000, stock: { takeProfitPct: cfg.stockTakeProfitPct, stopLossPct: cfg.stockStopLossPct, maxHoldTradingDays: cfg.stockMaxHoldDays }, usMarket: market.reason },
      heldAll.map((p) => ({ chain: p.chain ?? "base", token: p.token, symbol: p.symbol, costUsd: p.costUsd, valueUsd: p.last?.valueUsd ?? null, openedAt: p.openedAt })),
      { client: outside.claude(env().ANTHROPIC_API_KEY!), model: cfg.llmModel, effort: cfg.llmEffort, requireNonPrice: cfg.citeNonPrice },
      stocksData,
      isBase ? BASE_PICK : SOLANA_PICK
    );
  }
  if (d.llm?.error && LLM_DOWN_RE.test(d.llm.error)) await state.setString(LLM_DOWN_KEY, d.llm.error.slice(0, 300), 7 * 86_400);
  if (d.llm) {
    const u = d.llm.usage;
    const price = CLAUDE_USD_PER_MTOK[d.llm.modelServed ?? d.llm.modelRequested];
    const calls = (d as { citationCheck?: { retried?: boolean } }).citationCheck?.retried ? 2 : 1;
    const cc = (d as { citationCheck?: { retry?: { claims: number[]; ids: number } | null } }).citationCheck;
    r.claude = {
      calls,
      inputTokens: u?.inputTokens ?? 0,
      outputTokens: u?.outputTokens ?? 0,
      costUsd: u ? (price ? r6((u.inputTokens * price[0] + u.outputTokens * price[1]) / 1e6) : null) : 0,
      ...(d.prompt ? { fields: d.prompt.fields, linesShown: d.prompt.shown, valuesHidden: d.prompt.hidden } : {}),
      retry: cc?.retry ? { claims: cc.retry.claims, ids: cc.retry.ids } : null,
    };
  }
  const { llm, ...rest } = d;
  r.decision = { ...rest, llm: await keepLlm(r.id, llm), ...(llm ? { usedNansen: usedNansen(d.usedData), usedEdinet: usedEdinet(d.usedData) } : {}) };
  if (d.action !== "buy" || !d.token) {
    r.notes.push(`no buy: ${d.reason.slice(0, 200)}`);
    return finish();
  }

  // 6–7 run one at a time across chains: the caps are read again inside, then the buy.
  return withBuyLock(() => buyStep(chain, r, d, cands, { cfg, buyMax, dryRun, isBase, day, forced: !!opts.force, finish }));
}

async function buyStep(
  chain: ChainOps,
  r: SelectRun,
  d: PickDecision,
  cands: Candidate[],
  o: { cfg: Settings; buyMax: number; dryRun: boolean; isBase: boolean; day: string; forced: boolean; finish: () => Promise<SelectRun> }
): Promise<SelectRun> {
  const { cfg, buyMax, dryRun, isBase, day, finish } = o;
  if (!d.token) return finish();
  // 6. Caps. Over a cap → recorded and not sent (never cut down).
  const heldNow = await positionsAll(dryRun, chain.id);
  const heldCost = heldNow.reduce((a, p) => a + p.costUsd, 0);
  const usdcWallet = await chain.usdcBalance();
  const morphoNow = isBase && !dryRun ? await outside.morphoAssets(cfg).catch(() => null) : null;
  const usdcNow = usdcWallet === null ? null : usdcWallet + (morphoNow ?? 0);
  const nativeNow = chain.reserveNative ? await chain.nativeBalance() : null;
  const usd = d.sizeUsd;
  let refused =
    usd > buyMax + 1e-9
      ? `over the per-buy cap $${buyMax}`
      : heldCost + usd > cfg.heldMaxUsd + 1e-9
        ? `would take positions on all chains to $${(heldCost + usd).toFixed(2)} at cost (max $${cfg.heldMaxUsd})`
        : heldNow.length + 1 > cfg.maxTokens
          ? `over ${cfg.maxTokens} tokens across chains`
          : usdcNow !== null && usdcNow - usd < chain.reserveUsdc - 1e-9
            ? `would take USDC ${usdcNow.toFixed(2)} below the $${chain.reserveUsdc} reserve`
            : chain.reserveNative && nativeNow !== null && nativeNow < chain.reserveNative.amount - 1e-12
              ? `${chain.reserveNative.symbol} ${nativeNow.toFixed(6)} is below the ${chain.reserveNative.amount} ${chain.reserveNative.symbol} kept for fees`
              : usd < 0.5
                ? "below $0.50"
                : null;
  // Token-2022 (Solana): record the extensions; a paused token is blocked, not bought.
  if (chain.tokenFacts) {
    r.token2022 = await chain.tokenFacts(d.token);
    if (r.token2022?.paused) {
      refused = refused ?? "the issuer has paused the token";
      await state.hashSet(blockedKey(chain), d.token, { at: new Date().toISOString(), reason: `paused by the issuer (${r.id})` });
    }
  }
  // The round trip must have been quoted at the amount sent: quoted again when Claude chose less.
  const c = cands.find((x) => x.pool.base.address === d.token)!;
  let rt: Sellability = c.sell;
  if (!refused && Math.abs(rt.testUsd - usd) > 0.005) {
    rt = await chain.sellability(c.pool.base, usd);
    r.sellability.push(rt);
    if (!rt.ok) refused = `the round trip at $${usd.toFixed(2)} does not pass: ${rt.reason.slice(0, 160)}`;
  }
  if (!refused && Math.abs(rt.testUsd - usd) > 0.005) refused = `the round trip was quoted at $${rt.testUsd.toFixed(2)}, not at the $${usd.toFixed(2)} to send`;
  r.plan = { token: d.token, symbol: d.symbol, usd, refused, forced: o.forced, quotedUsd: rt.testUsd };
  if (refused) {
    r.notes.push(`buy not sent: $${usd.toFixed(2)} of ${d.symbol} is ${refused}`);
    return finish();
  }

  // 6b. Base, live: the buy's amount comes out of Morpho first, and the swap waits for that withdrawal to be confirmed.
  if (isBase && !dryRun && morphoNow && morphoNow >= Math.max(1, cfg.morpho.minUsd)) {
    const wd = await outside.withdrawForBuy(usd, r.id, d.symbol, cfg);
    r.morpho = { beforeBuy: wd.run ? { id: wd.run.id, ok: wd.ok, amountUsd: wd.run.amountUsd, txs: wd.run.txs.map((t) => t.hash), note: wd.note } : null, after: null };
    if (!wd.ok) {
      r.plan.refused = wd.note;
      r.notes.push(`buy not sent: ${wd.note}`);
      return finish();
    }
    const usdcAfter = await chain.usdcBalance();
    if (usdcAfter !== null && usdcAfter - usd < chain.reserveUsdc - 1e-9) {
      r.plan.refused = `after the withdrawal the wallet holds USDC ${usdcAfter.toFixed(2)}: the buy would take it below the $${chain.reserveUsdc} reserve`;
      r.notes.push(`buy not sent: ${r.plan.refused}`);
      return finish();
    }
    r.notes.push(wd.note);
  }

  // 7. USDC → token, on the venue whose round trip at this amount passed.
  const venue: Venue = rt.venue ?? c.sell.venue ?? chain.venues[0];
  const sw = await chain.swap({ side: "buy", tokenIn: chain.usdc, tokenOut: d.token, amountIn: toUnits(usd, 6), usd }, venue, dryRun);
  if (typeof sw === "string") {
    r.notes.push(`${sw}: buy not attempted`);
    return finish();
  }
  r.swap = sw;
  r.gasUsd = await chain.gasUsd(sw);
  const got = dryRun ? sw.quote?.amountOut : sw.receipt?.ok ? sw.receipt.amountOut : undefined;
  if (sw.error || !got || BigInt(got) <= 0n) {
    r.notes.push(`buy failed: ${sw.error ?? "nothing received"}`);
    return finish();
  }
  const pos: Position = {
    ...(isBase ? {} : { chain: chain.id }),
    token: d.token,
    symbol: d.symbol,
    decimals: c.pool.base.decimals,
    pool: c.pool.address,
    source: c.source ?? "trending",
    ...(o.forced ? { forced: true } : {}),
    stock: c.source === "stocks" || chain.isStock(c.pool.base),
    venue,
    dryRun,
    amount: got,
    costUsd: dryRun ? usd : Number(BigInt(sw.receipt!.amountIn)) / 1e6,
    gasUsd: r.gasUsd ?? 0,
    openedAt: new Date().toISOString(),
    runId: r.id,
    ...(r.token2022 !== undefined ? { token2022: r.token2022 } : {}),
    last: null,
  };
  // Bought: whatever Upstash does, the position is kept and its exits run.
  await holdings.write({ fn: "hashSet", key: posKey(chain, dryRun), field: pos.token, value: pos });
  r.position = pos;
  if (!dryRun) await holdings.write({ fn: "count", day, prefix: chain.prefix, field: "buys", add: 1 }, { fn: "count", day, prefix: chain.prefix, field: "swap_usd", add: pos.costUsd });
  r.notes.push(`${dryRun ? "paper " : ""}bought ${d.symbol} for $${pos.costUsd.toFixed(2)}`);

  // A transfer fee the quotes did not show: the wallet received clearly less than quoted.
  if (!dryRun && sw.quote?.amountOut) {
    const quoted = BigInt(sw.quote.amountOut);
    const slip = isBase ? cfg.tokenSlippagePct : cfg.solana.slippagePct;
    const floor = (quoted * BigInt(Math.round((100 - slip - 0.5) * 100))) / 10_000n;
    if (BigInt(got) < floor) {
      const short = 100 - Number((BigInt(got) * 10_000n) / quoted) / 100;
      r.notes.push(`received ${short.toFixed(2)}% less than quoted: treated as a transfer fee, token blocked and sold`);
      await holdings.write({ fn: "hashSet", key: blockedKey(chain), field: pos.token, value: { at: new Date().toISOString(), reason: `received ${short.toFixed(2)}% less than quoted (${r.id})` } });
      await exitPosition(pos.token, "transfer_fee", { dryRun: false, chain: chain.id }).catch((e) => r.errors.push(`transfer-fee exit: ${err(e)}`));
    }
  }
  return finish();
}

/** A Morpho run as the select record keeps it. */
const brief = (m: MorphoRun) => ({ id: m.id, ok: m.ok, action: m.action, amountUsd: m.amountUsd, txs: m.txs.map((t) => t.hash), error: m.check.reason ?? m.error });

/** Data paid per seller (CoinGecko, Nansen, …) in a cycle. */
export function bySeller(bought: SelectRun["research"]["bought"]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of bought) {
    if (!b.tx) continue;
    const name = trustedSeller(b.host)?.name ?? b.host;
    out[name] = r6((out[name] ?? 0) + (b.amountUsd ?? b.quotedUsd ?? 0));
  }
  return out;
}

/**
 * The major tokens of the chain (MAJOR_TOKENS): one CoinGecko token_price call
 * for all of them, ranked by its market cap; the top TRADING_MAJORS_TOP get
 * token info → their most liquid pool → the same filters as a trending pool →
 * the round trip at the amount that could be bought.
 */
async function majorCandidates(o: {
  chain: ChainOps;
  r: SelectRun;
  at: Date;
  buy: (list: Array<{ key: string; target: Target }>) => Promise<ResearchResult>;
  cg: Target;
  cands: Candidate[];
  heldSet: Set<string>;
  blockedNow: Set<string>;
  maxBuyNow: number;
  market: MarketState;
  cfg: Settings;
}): Promise<void> {
  const { chain, r, cfg } = o;
  const taken = new Set(o.cands.map((c) => c.pool.base.address));
  const list = cfg.majorTokens[chain.id].map((t) => ({ address: chain.norm(t.address), symbol: t.symbol }));
  const m: NonNullable<SelectRun["majors"]> = { ranked: [], results: [] };
  r.majors = m;
  const res = await o.buy([{ key: "major_prices", target: stocksTarget(o.cg, list.map((t) => t.address), chain.network) }]);
  const prices = res.bought[0];
  if (!prices || !usable(prices)) {
    r.notes.push(`major token prices not usable: ${prices ? prices.record.verdict : res.skipped[0]?.reason ?? "not bought"}`);
    return;
  }
  const reads = parseStocks(prices.json, list, chain.network).sort((a, b) => (b.marketCapUsd ?? -1) - (a.marketCapUsd ?? -1));
  m.ranked = reads.map((s, i) => ({ rank: i + 1, token: s.address, symbol: s.symbol, marketCapUsd: s.marketCapUsd, volume24hUsd: s.volume24hUsd }));
  const fresh = reads.filter((s) => {
    const why = taken.has(s.address) ? "already a candidate" : o.heldSet.has(s.address) ? "already held" : o.blockedNow.has(s.address) ? "blocked after a failed check" : null;
    if (why) m.results.push({ token: s.address, symbol: s.symbol, result: why });
    return !why;
  });
  await chain.prepare?.();
  for (const s of fresh.slice(0, cfg.majorTop)) {
    const rank = reads.indexOf(s) + 1;
    const note = (result: string) => m.results.push({ token: s.address, symbol: s.symbol, result });
    const key = `token_info:${s.symbol}`;
    const ti = await o.buy([{ key, target: tokenInfoTarget(o.cg, s.address, chain.network) }]);
    const b = ti.bought[0];
    if (!b || !usable(b)) {
      note(`token info not usable: ${b ? b.record.verdict : ti.skipped[0]?.reason ?? "not bought"}`);
      continue;
    }
    const pool = poolFromTokenInfo(b.json, s.address, chain.network, o.at);
    // The pool's entry often has no market cap; the listing's (what the majors are ranked by) is the token's.
    if (pool && pool.marketCapUsd === null) pool.marketCapUsd = s.marketCapUsd;
    if (!pool) {
      note("no pool where it is the base token");
      continue;
    }
    const f = filterPools([pool], cfg.filters, { held: o.heldSet, blocked: o.blockedNow, marketOpen: o.market.open, isStock: (t) => chain.isStock(t), stocksAllowed: chain.stocksAllowed, network: chain.network, quotes: chain.quotes, communityOptional: true, allowQuoteAsToken: true });
    if (!f.passed.length) {
      note(`filtered out: ${f.dropped[0]?.detail.join("; ") ?? "?"}`);
      continue;
    }
    const sell = await chain.sellability(pool.base, o.maxBuyNow);
    r.sellability.push(sell);
    if (!sell.ok) {
      note(`round trip: ${sell.reason.slice(0, 120)}`);
      continue;
    }
    note("candidate");
    r.candidates.push({ token: s.address, symbol: pool.base.symbol ?? s.symbol, rank: 0, info: b.record.verdict, source: "major", venue: sell.venue });
    o.cands.push({ pool, sell, info: b, source: "major", listed: prices, majorRank: rank });
  }
  for (const s of fresh.slice(cfg.majorTop)) m.results.push({ token: s.address, symbol: s.symbol, result: `below the top ${cfg.majorTop} by market cap` });
}

const trackedKey = (c: ChainOps) => `${c.prefix}:nansen:tracked`;
const smSinceKey = (c: ChainOps) => `${c.prefix}:nansen:since`;

/**
 * Nansen's candidates for one cycle: the tracking list (bought once a day),
 * the tracked wallets' buys since the last cycle, Smart Money netflow; each
 * token gets CoinGecko token info and the same filters and round trip as a
 * trending one. Tokens already among the candidates are not added again.
 */
async function smartMoneyCandidates(o: {
  chain: ChainOps;
  r: SelectRun;
  sm: ReturnType<typeof smartMoneyConfig>;
  at: Date;
  day: string;
  payer: string;
  buyNansen: (kind: NansenKind, list: Array<{ key: string; target: Target | null }>) => Promise<ResearchResult | null>;
  buy: (list: Array<{ key: string; target: Target }>) => Promise<ResearchResult>;
  cg: Target;
  cands: Candidate[];
  heldSet: Set<string>;
  blockedNow: Set<string>;
  maxBuyNow: number;
  market: MarketState;
  cfg: Settings;
}): Promise<void> {
  const { chain, r, sm, at } = o;
  const smr = r.smartMoney!;
  const net = nansenChain(chain.id);
  const network = chain.dataTarget(o.cg).network;
  const target = (kind: NansenKind, body: Record<string, unknown>) => nansenTarget(kind, body, { network, payer: o.payer });
  const nowMs = at.getTime();
  const sinceRaw = await state.getString(smSinceKey(chain));
  const sinceMs = sinceRaw ? Math.max(Date.parse(sinceRaw), nowMs - 24 * 3_600_000) : nowMs - o.cfg.selectEveryMs;
  await state.setString(smSinceKey(chain), at.toISOString(), 7 * 86_400);

  // The tracking list: once a JST day, the 30- and 90-day spot leaderboards.
  let tracked: TrackedList | null = null;
  const stored = await state.getString(trackedKey(chain));
  const prev = stored ? (JSON.parse(stored) as TrackedList) : null;
  if (sm.trackedTraders.enabled === false) tracked = null;
  else if (prev && prev.date === o.day) tracked = prev;
  else {
    const tfs = sm.trackedTraders.timeframes;
    const res = await o.buyNansen("pnl_leaderboard", tfs.map((tf) => ({ key: `nansen_pnl_leaderboard_${tf}d`, target: target("pnl_leaderboard", nansenBodies.leaderboard(net, tf, sm.trackedTraders)) })));
    const boards = res ? Object.fromEntries(tfs.map((tf) => [String(tf), res.bought.find((b) => b.key === `nansen_pnl_leaderboard_${tf}d`)])) : {};
    if (res && tfs.every((tf) => boards[String(tf)] && usable(boards[String(tf)]!))) {
      tracked = trackedFrom(Object.fromEntries(tfs.map((tf) => [String(tf), boards[String(tf)]!.json])), sm.trackedTraders, chain.id, o.day);
      await state.setString(trackedKey(chain), JSON.stringify(tracked), 7 * 86_400);
    } else {
      tracked = prev;
      smr.notes.push(`tracking list not refreshed today${prev ? ` (using ${prev.date}'s)` : ""}`);
    }
  }
  if (tracked) smr.tracked = { date: tracked.date, counts: tracked.counts, wallets: tracked.wallets.length, fresh: tracked.date === o.day };

  const taken = new Set([...o.cands.map((c) => c.pool.base.address), ...o.heldSet, ...o.blockedNow]);
  const added: Array<{ token: string; symbol: string | null; source: CandidateSource; context: { trackedBuys?: unknown; netflow?: unknown } }> = [];
  const norm = chain.norm;

  // The tracked wallets' buys since the last cycle.
  if (tracked?.wallets.length && sm.trackedTraders.enabled !== false) {
    const res = await o.buyNansen("dex_trades", [{ key: "nansen_dex_trades", target: target("dex_trades", nansenBodies.dexTrades(net, tracked.wallets.map((w) => w.address), sm.trackedBuys.perPage)) }]);
    const b = res?.bought[0];
    let tradesJson: unknown = b && usable(b) ? b.json : null;
    if (tradesJson !== null && !trackedSeen(tradesJson, tracked) && sm.trackedBuys.profilerFallbackMax > 0) {
      // Not in Smart Money's trades: each wallet's own DEX trades (Profiler), for the first few.
      const fb = await o.buyNansen(
        "profiler_dex_trades",
        tracked.wallets.slice(0, sm.trackedBuys.profilerFallbackMax).map((w) => ({ key: `nansen_profiler_dex_trades:${w.address.slice(0, 8)}`, target: target("profiler_dex_trades", nansenBodies.profilerTrades(net, w.address, sinceMs, nowMs)) }))
      );
      const rowsOf = (x: Bought) => (Array.isArray((x.json as any)?.data) ? (x.json as any).data : []);
      if (fb) tradesJson = { data: fb.bought.filter((x) => usable(x)).flatMap(rowsOf) };
      smr.notes.push("tracked wallets not in smart-money/dex-trades: profiler/dex-trades used");
    }
    const buys = tradesJson ? trackedBuys(tradesJson, tracked, sinceMs, { quotes: chain.quotes, minTradeUsd: sm.trackedBuys.minTradeUsd, norm }) : [];
    const stats = new Map(tracked.wallets.map((w) => [w.address, w]));
    smr.trackedBuys = buys;
    for (const g of buys) {
      if (taken.has(g.token)) continue;
      taken.add(g.token);
      added.push({
        token: g.token,
        symbol: g.symbol,
        source: "tracked",
        context: { trackedBuys: { ...g, wallets: [...new Set(g.buys.map((x) => x.wallet))].map((a) => ({ address: a, label: stats.get(a)?.label ?? null, ...stats.get(a)?.stats })) } },
      });
    }
  }

  // Smart Money netflow: large 24h inflows outside the candidates.
  const nf = sm.netflow.enabled === false ? null : await o.buyNansen("netflow", [{ key: "nansen_netflow", target: target("netflow", nansenBodies.netflow(net, sm.netflow.perPage)) }]);
  const nfb = nf?.bought[0];
  if (nfb && usable(nfb)) {
    const picks = netflowPicks(nfb.json, { minUsd: sm.netflow.minNetflow24hUsd, max: sm.netflow.maxAdded, exclude: taken, quotes: chain.quotes, norm });
    smr.netflow = picks.map((p) => ({ token: p.token, symbol: p.symbol }));
    for (const p of picks) {
      taken.add(p.token);
      added.push({ token: p.token, symbol: p.symbol, source: "netflow", context: { netflow: p.row } });
    }
  }

  // With trending tokens off, only tokenized stocks are added.
  await chain.prepare?.();
  if (!o.cfg.trending) {
    for (const a of added.filter((x) => !chain.isStock({ address: x.token, symbol: x.symbol, name: null, decimals: null }))) smr.added.push({ token: a.token, symbol: a.symbol, source: a.source, result: "not a tokenized stock (trending tokens off)", stock: false });
    for (let i = added.length - 1; i >= 0; i--) if (!chain.isStock({ address: added[i].token, symbol: added[i].symbol, name: null, decimals: null })) added.splice(i, 1);
  }
  // Each added token: CoinGecko token info → its pool → the same filters → the round trip.
  for (const a of added.slice(0, sm.maxAddedCandidates)) {
    const key = `token_info:${a.symbol ?? a.token}`;
    const res = await o.buy([{ key, target: tokenInfoTarget(o.cg, a.token, chain.network) }]);
    const b = res.bought[0];
    const note = (result: string) => smr.added.push({ token: a.token, symbol: a.symbol, source: a.source, result, stock: chain.isStock({ address: a.token, symbol: a.symbol, name: null, decimals: null }) });
    if (!b || !usable(b)) {
      note(`token info not usable: ${b ? b.record.verdict : res.skipped[0]?.reason ?? "not bought"}`);
      continue;
    }
    const pool = poolFromTokenInfo(b.json, a.token, chain.network, at);
    if (!pool) {
      note("no pool where it is the base token");
      continue;
    }
    const f = filterPools([pool], o.cfg.filters, { held: o.heldSet, blocked: o.blockedNow, marketOpen: o.market.open, isStock: (t) => chain.isStock(t), stocksAllowed: chain.stocksAllowed, network: chain.network, quotes: chain.quotes, communityOptional: true });
    if (!f.passed.length) {
      note(`filtered out: ${f.dropped[0]?.detail.join("; ") ?? "?"}`);
      continue;
    }
    const sell = await chain.sellability(pool.base, o.maxBuyNow);
    r.sellability.push(sell);
    if (!sell.ok) {
      note(`round trip: ${sell.reason.slice(0, 120)}`);
      continue;
    }
    note("candidate");
    r.candidates.push({ token: a.token, symbol: pool.base.symbol ?? a.symbol, rank: 0, info: b.record.verdict, source: a.source, venue: sell.venue });
    o.cands.push({ pool, sell, info: b, source: a.source, smartMoney: a.context });
  }
  for (const a of added.slice(sm.maxAddedCandidates)) smr.added.push({ token: a.token, symbol: a.symbol, source: a.source, result: `over ${sm.maxAddedCandidates} added candidates` });
}

const edinetCacheKey = (kind: "sec" | "signals", id: string) => `trading:edinet:${kind}:${id}`;
type EdinetCached = { status: "filings" | "none" | "signals"; body: string | null; tx: string | null; at: string; usd: number | null };

/**
 * EDINET402 for the tokenized-stock candidates: the company's SEC filings
 * (once a ticker a New York day: later cycles reuse the answer) and the
 * off-hours signals for each date since the last trading day (once a date).
 * The unpaid request comes first: a 404 (no token, nothing filed) and a
 * signals date with none are free and are given to Claude as such.
 */
async function edinetForCandidates(o: {
  chain: ChainOps;
  r: SelectRun;
  at: Date;
  stocks: Candidate[];
  buy: (list: Array<{ key: string; target: Target }>) => Promise<ResearchResult>;
}): Promise<void> {
  const e = o.r.edinet!;
  const ny = usMarket(o.at.getTime()).nyDate;
  const keep = 3 * 86_400;
  const fetchOnce = async (kind: "sec" | "signals", id: string, url: string, key: string, target: () => Target | null): Promise<(EdinetCached & { cached: boolean }) | { error: string }> => {
    const ck = edinetCacheKey(kind, kind === "sec" ? `${id}:${ny}` : id);
    const hit = await state.getString(ck);
    if (hit) return { ...(JSON.parse(hit) as EdinetCached), cached: true };
    const free = await outside.edinetFree(url);
    let got: EdinetCached | null = null;
    if (free.status === 404 || (free.status === 200 && free.json)) {
      got = { status: free.status === 404 ? "none" : kind === "sec" ? "filings" : "signals", body: JSON.stringify(free.json), tx: null, at: new Date().toISOString(), usd: 0 };
    } else if (free.status === 402) {
      const t = target();
      if (!t) return { error: "EDINET402 is not on the allowlist" };
      const res = await o.buy([{ key, target: t }]);
      const b = res.bought[0];
      if (!b || !usable(b)) return { error: b ? `${b.record.verdict}: ${b.record.verdict_reason.slice(0, 120)}` : res.skipped[0]?.reason ?? "not bought" };
      got = { status: kind === "sec" ? "filings" : "signals", body: b.body, tx: b.record.tx, at: new Date().toISOString(), usd: b.record.amount_usd ?? b.record.quoted_usd };
    } else return { error: `HTTP ${free.status || "no answer"} to the unpaid request` };
    await state.setString(ck, JSON.stringify(got), keep);
    return { ...got, cached: false };
  };

  // Off-hours signals: each date since the last trading day, once.
  const signals: Array<{ date: string; json: unknown }> = [];
  for (const date of signalDates(o.at.getTime())) {
    const s = await fetchOnce("signals", date, edinetUrls.signals(date), `edinet_signals:${date}`, () => edinetTarget("signals", date));
    if ("error" in s) {
      e.signals.push({ date, result: s.error, tx: null });
      continue;
    }
    e.signals.push({ date, result: s.cached ? "read earlier" : s.tx ? "bought" : "none (free)", tx: s.tx });
    try {
      signals.push({ date, json: s.body ? JSON.parse(s.body) : null });
    } catch {
      /* unreadable */
    }
  }

  // Each candidate's SEC filings.
  for (const c of o.stocks) {
    const ticker = edinetTicker(c.pool.base.symbol, o.chain.id);
    if (!ticker) {
      e.companies.push({ symbol: c.pool.base.symbol, ticker: "?", result: "no ticker to ask for", tx: null });
      continue;
    }
    const key = dataKey.edinet(c);
    const s = await fetchOnce("sec", ticker, edinetUrls.company(ticker), key, () => edinetTarget("company", ticker));
    if ("error" in s) {
      e.companies.push({ symbol: c.pool.base.symbol, ticker, result: s.error, tx: null });
      continue;
    }
    e.companies.push({ symbol: c.pool.base.symbol, ticker, result: s.status === "none" ? "no filings (404, free)" : s.cached ? "read earlier today" : "bought", tx: s.tx });
    c.edinet = { key, ticker, status: s.status === "none" ? "none" : "filings", body: s.body, tx: s.tx, at: s.at, signals: signals.flatMap((x) => signalsFor(x.json, ticker).map((v) => ({ date: x.date, signal: v }))) };
    const rc = o.r.candidates.find((x) => x.token === c.pool.base.address);
    if (rc) rc.edinet = s.status === "none" ? `${key} (none)` : key;
  }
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

/** Quotes in a row at the trigger that set the profit lock: one odd quote does not. */
export const LOCK_QUOTES = 2;

/**
 * The profit lock's state after a review's quote. Two quotes in a row at or above
 * the trigger set it; it is never unset. A review without a quote changes nothing.
 * Tokenized stocks have none (their take profit is below the trigger).
 */
export function lockAfter(
  p: Pick<Position, "stock" | "lockStreak" | "lockedAt" | "lockedPct">,
  pnlPct: number | null,
  cfg: Pick<Settings, "lockTriggerPct">,
  nowMs: number
): Pick<Position, "lockStreak" | "lockedAt" | "lockedPct"> {
  const same = { lockStreak: p.lockStreak, lockedAt: p.lockedAt, lockedPct: p.lockedPct };
  if (p.stock || p.lockedAt || pnlPct === null) return same;
  const lockStreak = pnlPct >= cfg.lockTriggerPct ? (p.lockStreak ?? 0) + 1 : 0;
  return lockStreak >= LOCK_QUOTES ? { lockStreak, lockedAt: new Date(nowMs).toISOString(), lockedPct: pnlPct } : { ...same, lockStreak };
}

/**
 * The rule a position meets now, if any.
 * With the profit lock set, it is sold at the lock's floor or below.
 * A tokenized stock: +stockTakeProfit / −stockStopLoss / stockMaxHoldDays US
 * trading days; while the US market is closed only the stop loss applies.
 */
export function exitRule(
  p: Pick<Position, "openedAt" | "stock" | "lockedAt">,
  pnlPct: number | null,
  cfg: Pick<Settings, "takeProfitPct" | "stopLossPct" | "maxHoldMs" | "stockTakeProfitPct" | "stockStopLossPct" | "stockMaxHoldDays"> & Partial<Pick<Settings, "lockFloorPct">>,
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
  if (p.lockedAt && cfg.lockFloorPct !== undefined && pnlPct !== null && pnlPct <= cfg.lockFloorPct) return "profit_lock";
  if (pnlPct !== null && pnlPct <= -cfg.stopLossPct) return "stop_loss";
  if (nowMs - Date.parse(p.openedAt) >= cfg.maxHoldMs) return "expiry";
  return null;
}

let exiting = false;

/** The newest live sales, newest first: read once from the exit records, then kept as this process sells. */
interface Sale {
  at: string;
  chain: ChainId;
  token: string;
  symbol: string | null;
  stock?: boolean;
}
let sales: Sale[] | null = null;
async function recentSales(): Promise<Sale[]> {
  if (!sales) {
    const rows = await state.listRange<ExitRun>(EXIT_RUNS_KEY, 0, 19);
    sales = rows.filter((x) => !x.dryRun && x.realizedUsd !== null).map((x) => ({ at: x.at, chain: x.chain ?? "base", token: x.token, symbol: x.symbol, stock: x.position?.stock }));
  }
  return sales;
}
/** What was sold less than `withinMs` ago: the cycle a sale starts must not buy the same thing straight back. */
async function justSold(nowMs: number, withinMs: number): Promise<Sale[]> {
  return (await recentSales()).filter((s) => nowMs - Date.parse(s.at) < withinMs);
}
export function resetSalesForTest(): void {
  sales = null;
}

/**
 * Whether a chain's cycle is due, and why if early. Every `everyMs`; at once
 * after a sale on the chain (its USDC is back and a place is free: a 48-hour
 * sale comes minutes after a cycle, so the place used to stay empty for three
 * hours); and, for a sale on another chain, half of `everyMs` after that
 * chain's own look, so the two chains take turns.
 */
export function selectDue(o: { id: ChainId; nowMs: number; everyMs: number; last: Partial<Record<ChainId, string | null>>; sales: Array<{ at: string; chain: ChainId; symbol: string | null }> }): { due: boolean; early: string | null } {
  const last = o.last[o.id];
  if (!last || o.nowMs - Date.parse(last) >= o.everyMs - 5_000) return { due: true, early: null };
  const since = o.sales.filter((s) => Date.parse(s.at) > Date.parse(last));
  const own = since.find((s) => s.chain === o.id);
  if (own) return { due: true, early: `started early: ${own.symbol ?? "a token"} was sold at ${own.at}` };
  const other = since[0];
  if (other && o.nowMs - Math.max(Date.parse(other.at), Date.parse(o.last[other.chain] ?? other.at)) >= o.everyMs / 2 - 5_000)
    return { due: true, early: `started early: ${other.symbol ?? "a token"} was sold on ${other.chain} at ${other.at}` };
  return { due: false, early: null };
}

/** Whether a cycle comes due within `ms` on any chain. */
export async function selectWithin(ms: number, nowMs = Date.now()): Promise<boolean> {
  const cfg = settings();
  if (!cfg.select) return false;
  const last: Partial<Record<ChainId, string | null>> = {};
  for (const id of cfg.chains) last[id] = await state.getString(lastKey(ops(id)));
  const sales = await recentSales();
  return cfg.chains.some((id) => selectDue({ id, nowMs: nowMs + ms, everyMs: cfg.selectEveryMs, last, sales }).due);
}

/** For the watch outside: when the review last went through every live position, and when each was last quoted. */
const startedAt = Date.now();
let reviewedAt: number | null = null;
const quotedAt = new Map<string, number>();
export const WATCH_LIMIT_MS = 15 * 60_000;

export interface TradingHealth {
  ok: boolean;
  /** review_stopped: no whole review for 15 min. unquoted: a position without a quote for 15 min. store_down: Upstash not answering for 15 min (sells go on, buys wait). */
  problems: Array<"review_stopped" | "unquoted" | "store_down">;
  at: string;
  reviewedAt: string | null;
  positions: number;
  unquoted: number;
  store: { ok: boolean; downSince: string | null; waiting: number };
}
/** From memory only: it answers while Upstash does not. */
export function tradingHealth(nowMs = Date.now()): TradingHealth {
  const cfg = settings();
  const late = (ms: number) => nowMs - ms > WATCH_LIMIT_MS;
  const live = cfg.chains.flatMap((id) => holdings.inCopy<Position>(posKey(ops(id), false)).map((p) => ({ p, key: `${id}:${p.token}` })));
  const unquoted = live.filter(({ p, key }) => late(Math.max(quotedAt.get(key) ?? 0, startedAt, Date.parse(p.openedAt)))).length;
  const s = holdings.storeStatus();
  const problems: TradingHealth["problems"] = [];
  if (late(reviewedAt ?? startedAt)) problems.push("review_stopped");
  if (unquoted) problems.push("unquoted");
  if (s.downSince !== null && late(s.downSince)) problems.push("store_down");
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return { ok: !problems.length, problems, at: new Date(nowMs).toISOString(), reviewedAt: iso(reviewedAt), positions: live.length, unquoted, store: { ok: s.downSince === null, downSince: iso(s.downSince), waiting: s.waiting } };
}

/** Quote every position on every chain back to USDC and sell those that meet a rule; from the copy while Upstash does not answer. */
export async function exitReview(nowMs = Date.now()): Promise<ExitRun[]> {
  if (exiting) return [];
  exiting = true;
  let whole = true;
  try {
    const cfg = settings();
    const out: ExitRun[] = [];
    for (const id of cfg.chains) {
      const chain = ops(id);
      if (!chain.wallet()) continue;
      for (const dryRun of [false, true]) {
        const list = await positionsOrCopy(dryRun, id).then((x) => x.list, (e) => {
          if (!dryRun) whole = false;
          console.warn(`[TRADING] exit review, ${chain.label}: positions not read, and no copy (${err(e)})`);
          return [] as Position[];
        });
        // One position's error does not keep the others from being sold.
        for (const p of list) try {
          const q = await chain.quoteBack(p.token, p.amount, p.venue);
          const pnlPct = q.valueUsd === null ? null : Math.round((q.valueUsd / p.costUsd - 1) * 10_000) / 100;
          p.last = { at: new Date(nowMs).toISOString(), valueUsd: q.valueUsd, pnlPct, error: q.error };
          const wasLocked = !!p.lockedAt;
          Object.assign(p, lockAfter(p, pnlPct, cfg, nowMs));
          if (p.lockedAt && !wasLocked) console.log(`[TRADING] ${chain.label} ${p.symbol}${dryRun ? " (paper)" : ""}: profit locked at +${pnlPct}% (sold at +${cfg.lockFloorPct}% or below from now on)`);
          if (!dryRun && q.valueUsd !== null) quotedAt.set(`${id}:${p.token}`, Date.now());
          // Sold by hand while it was being quoted: not written back.
          if (!holdings.has(posKey(chain, dryRun), p.token)) continue;
          await holdings.write({ fn: "hashSet", key: posKey(chain, dryRun), field: p.token, value: p });
          const rule = exitRule(p, pnlPct, cfg, nowMs, outside.market(nowMs));
          if (!rule) continue;
          if (p.sellFailedAt && nowMs - Date.parse(p.sellFailedAt) < SELL_RETRY_MS) continue;
          const x = await exitPosition(p.token, rule, { dryRun, valueUsd: q.valueUsd, pnlPct, chain: id });
          if (x) out.push(x);
        } catch (e) {
          console.warn(`[TRADING] exit review, ${chain.label} ${p.symbol}: ${err(e)}`);
        }
      }
    }
    if (whole) reviewedAt = Date.now();
    return out;
  } finally {
    exiting = false;
  }
}

/** Being sold now: a manual sell and the review do not sell the same position twice. */
const selling = new Set<string>();

/** Sell one position back to USDC (a rule, or a manual request). */
export async function exitPosition(token: string, reason: ExitReason, o: { dryRun: boolean; valueUsd?: number | null; pnlPct?: number | null; chain?: ChainId }): Promise<ExitRun | null> {
  const chain = ops(o.chain ?? "base");
  const key = `${posKey(chain, o.dryRun)}:${chain.norm(token)}`;
  if (selling.has(key)) return null;
  selling.add(key);
  try {
    return await sellPosition(chain, token, reason, o);
  } finally {
    selling.delete(key);
  }
}

async function sellPosition(chain: ChainOps, token: string, reason: ExitReason, o: { dryRun: boolean; valueUsd?: number | null; pnlPct?: number | null }): Promise<ExitRun | null> {
  const isBase = chain.id === "base";
  const p = (await holdings.read<Position>(posKey(chain, o.dryRun))).rows[chain.norm(token)];
  if (!p) return null;
  const at = new Date();
  const x: ExitRun = {
    kind: "exit",
    ...(isBase ? {} : { chain: chain.id }),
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
  let amount = BigInt(p.amount);
  if (!p.dryRun) {
    // Never more than the wallet holds.
    const bal = await chain.tokenBalance(p.token);
    if (bal !== null && bal < amount) {
      x.notes.push(`wallet holds ${bal}, position says ${amount}: selling what is held`);
      amount = bal;
    }
  }
  // Token-2022 (Solana): a paused token cannot move; it is blocked and kept.
  const facts = chain.tokenFacts ? await chain.tokenFacts(p.token) : null;
  if (facts?.paused) {
    x.errors.push("the issuer has paused the token: it cannot be sold now");
    await holdings.write({ fn: "hashSet", key: blockedKey(chain), field: p.token, value: { at: at.toISOString(), reason: "paused by the issuer at a sell" } });
  } else if (amount <= 0n) x.errors.push("nothing to sell");
  else {
    // The position's venue; if it has no route now, the other.
    const sellPlan = { side: "sell" as const, tokenIn: p.token, tokenOut: chain.usdc, amountIn: amount, usd: x.valueUsd ?? p.costUsd };
    const order = chain.venues.length > 1 ? orderFrom(p.venue) : chain.venues;
    let sw = await chain.swap(sellPlan, order[0], p.dryRun);
    if (typeof sw !== "string" && sw.error && !sw.circle && order[1] && /no route|routing|route gives|quote gives|\[KYBER\]|\[UNISWAP\] \/quote/i.test(sw.error)) {
      x.notes.push(`${order[0]}: ${sw.error.slice(0, 160)}; sold through ${order[1]}`);
      sw = await chain.swap(sellPlan, order[1], p.dryRun);
    }
    if (typeof sw === "string") x.errors.push(sw);
    else {
      x.swap = sw;
      x.gasUsd = await chain.gasUsd(sw);
      const out = p.dryRun ? sw.quote?.amountOut : sw.receipt?.ok ? sw.receipt.amountOut : undefined;
      if (!sw.error && out) {
        x.proceedsUsd = Number(BigInt(out)) / 1e6;
        x.realizedUsd = r6(x.proceedsUsd - p.costUsd);
      } else x.errors.push(`sell failed: ${sw.error ?? "nothing received"}`);
    }
  }
  if (x.realizedUsd !== null) {
    await holdings.write({ fn: "hashDel", key: posKey(chain, p.dryRun), field: p.token });
    if (!p.dryRun) {
      sales?.unshift({ at: x.at, chain: chain.id, token: p.token, symbol: p.symbol, stock: p.stock });
      await holdings.write({ fn: "count", day: x.day, prefix: chain.prefix, field: "sells", add: 1 });
    }
  } else {
    await holdings.write({ fn: "hashSet", key: posKey(chain, p.dryRun), field: p.token, value: { ...p, sellFailedAt: at.toISOString() } });
  }
  await holdings.write({ fn: "publish", list: EXIT_RUNS_KEY, value: x }, ...(x.dryRun ? [] : [{ fn: "publish" as const, list: PERF_EXITS_KEY, value: perfExit(x), keep: PERF_KEEP }]));
  console.log(`[TRADING] ${chain.label} exit ${x.symbol}${x.dryRun ? " (paper)" : ""} ${reason}: ${x.realizedUsd !== null ? `realized $${x.realizedUsd}` : x.errors.join("; ")}`);
  return x;
}

/** Loops (index.ts calls this every minute). Each chain's last select is in Upstash, so a restart does not run it early. */
let lastExit = 0;
/** Upstash key of the track record's start (aa.x402jp.com 運用成績). */
export const PERFORMANCE_SINCE_KEY = "trading:performance:since";

/**
 * The track record starts the first time both chains run live with this
 * version (the $50 / $100 caps), unless TRADING_PERFORMANCE_SINCE says when.
 */
export async function ensurePerformanceSince(nowMs = Date.now(), cfg = settings()): Promise<string | null> {
  if (process.env.TRADING_PERFORMANCE_SINCE) return process.env.TRADING_PERFORMANCE_SINCE;
  const have = await state.getString(PERFORMANCE_SINCE_KEY);
  if (have) return have;
  const allLive = cfg.chains.every((c) => (c === "solana" ? !cfg.solana.dryRun : !cfg.dryRun));
  if (!allLive) return null;
  const at = new Date(nowMs).toISOString();
  await state.setString(PERFORMANCE_SINCE_KEY, at);
  console.log(`[TRADING] track record starts ${at} (both chains live, caps $${cfg.buyMaxUsd} a buy / $${cfg.heldMaxUsd} held)`);
  return at;
}

export async function tick(nowMs = Date.now()): Promise<void> {
  const cfg = settings();
  await ensurePerformanceSince(nowMs, cfg).catch((e) => console.warn(`[TRADING] performance start: ${err(e)}`));
  if (nowMs - lastExit >= cfg.exitEveryMs - 5_000) {
    lastExit = nowMs;
    await exitReview(nowMs).catch((e) => console.warn(`[TRADING] exit review: ${err(e)}`));
    follow("review", () => after.review?.(nowMs));
  }
  if (!cfg.select) return;
  // No buys while the positions cannot be read, or a sale is not recorded yet; the cycle runs as soon as they can.
  if (!(await holdings.ready())) return;
  const sold = await recentSales().catch((e) => (console.warn(`[TRADING] recent sales: ${err(e)}`), [] as Sale[]));
  const last: Partial<Record<ChainId, string | null>> = {};
  for (const id of cfg.chains) last[id] = await state.getString(lastKey(ops(id)));
  // The chain with a sale goes first: its USDC is free.
  const newSale = (id: ChainId) => sold.some((s) => s.chain === id && s.at > (last[id] ?? ""));
  for (const id of [...cfg.chains].sort((a, b) => Number(newSale(b)) - Number(newSale(a)))) {
    const chain = ops(id);
    const { due, early } = selectDue({ id, nowMs, everyMs: cfg.selectEveryMs, last, sales: sold });
    if (!due) continue;
    // A sale in this very tick is later than nowMs; the stamp must cover it, or it would start a second cycle.
    last[id] = new Date(Math.max(nowMs, ...sold.map((s) => Date.parse(s.at)))).toISOString();
    await state.setString(lastKey(chain), last[id] as string, 7 * 86_400);
    const bought: Bought[] = [];
    const run = await selectCycle({ chain: id, early, onBought: (b) => bought.push(...b) }).catch((e) => {
      console.warn(`[TRADING] ${chain.label} select: ${err(e)}`);
      return null;
    });
    follow("select", () => after.select?.({ chain: id, run, bought }));
  }
}

export async function selectStatus() {
  const cfg = settings();
  const chains: Record<string, unknown> = {};
  for (const id of cfg.chains) {
    const c = ops(id);
    const w = c.wallet();
    chains[id] = {
      wallet: w?.address ?? null,
      lastSelectAt: await state.getString(lastKey(c)),
      reserve: { usdc: c.reserveUsdc, native: c.reserveNative },
      venues: c.venues,
      today: await state.getDay(jstDay(), c.prefix),
      positions: { live: await positions(false, id), paper: await positions(true, id) },
      blocked: await blocked(id),
    };
  }
  const base = cfg.chains.includes("base") ? (chains.base as Record<string, any>) : null;
  return {
    enabled: cfg.select,
    chainsEnabled: cfg.chains,
    health: tradingHealth(),
    everyMin: cfg.selectEveryMs / 60_000,
    exitEveryMin: cfg.exitEveryMs / 60_000,
    lastSelectAt: base?.lastSelectAt ?? null,
    filters: cfg.filters,
    tokenInfoTop: cfg.tokenInfoTop,
    candidatesFrom: { trending: cfg.trending, majors: cfg.majors ? { top: cfg.majorTop, tokens: cfg.majorTokens } : false, stocks: true, nansen: smartMoneyConfig().enabled },
    morpho: { deposits: cfg.morpho.enabled, minUsd: cfg.morpho.minUsd, vault: morphoConfig()?.vault ?? null, inVaultUsd: base ? await outside.morphoAssets(cfg).catch(() => null) : null },
    stocks: cfg.stockTokens,
    venues: ["uniswap", "kyber"],
    solana: { dryRun: cfg.solana.dryRun, maxRoundTripLossPct: cfg.solana.maxRoundTripLossPct, slippagePct: cfg.solana.slippagePct, xstocks: cfg.solana.stocks, xstocksTop: cfg.solana.stockTop, jupiterKey: !!env().JUPITER_API_KEY },
    caps: { buyMaxUsd: cfg.buyMaxUsd, heldMaxUsd: cfg.heldMaxUsd, maxTokens: cfg.maxTokens, dataPerSelectUsd: cfg.dataPerSelectUsd, dataDailyUsd: cfg.dataDailyUsd, reserveUsdc: cfg.reserveUsdc, edinetReserveUsdc: cfg.edinetReserveUsdc, slippagePct: cfg.tokenSlippagePct },
    exits: { takeProfitPct: cfg.takeProfitPct, stopLossPct: cfg.stopLossPct, lockTriggerPct: cfg.lockTriggerPct, lockFloorPct: cfg.lockFloorPct, lockQuotes: LOCK_QUOTES, maxHoldH: cfg.maxHoldMs / 3_600_000 },
    stockExits: { takeProfitPct: cfg.stockTakeProfitPct, stopLossPct: cfg.stockStopLossPct, maxHoldTradingDays: cfg.stockMaxHoldDays, onlyStopLossWhileClosed: true },
    usMarket: usMarket(),
    positions: base?.positions ?? { live: [], paper: [] },
    blocked: base?.blocked ?? {},
    chains,
  };
}
