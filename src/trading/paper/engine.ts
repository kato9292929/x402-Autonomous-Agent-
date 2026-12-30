/**
 * The paper strategies beside the live trades (docs/paper-strategies.md).
 *
 *   afterSelect()  after each scheduled live cycle: the data it bought is used; if it
 *                  bought none, the least the strategies need is bought from their own
 *                  small budget. Each strategy picks at most one token, and each of its
 *                  exits "buys" $25 of it at the quote.
 *   review()       after each live exit review: every position quoted back to USDC, one
 *                  quote a token, and "sold" at the quote by its exit rule.
 *
 * Quotes only: nothing here calls chain.swap, signs or sends. It runs after the live
 * work, waits while live work is running, and an error or a timeout ends here.
 */
import { jstDay, settings } from "../config";
import { chainOps, type ChainId, type ChainOps } from "../chains";
import { research, usable, type Bought } from "../research";
import { coingeckoTrusted, trendingTarget, type Sellability } from "../trending";
import { stocksTarget } from "../stocks";
import { nansenBodies, nansenChain, nansenTarget, smartMoneyConfig } from "../nansen";
import { usMarket, type MarketState } from "../market";
import * as state from "../state";
import { blocked, exitRule, liveBusy, lockAfter, type AfterSelect } from "../select";
import { COMBOS, paperConfig, paperDataDailyUsd, paperOn, STOCK_ALL, TOKEN_ENTRIES, type Entry, type ExitName, type PaperConfig } from "./config";
import { eligibleStocks, pickAll, stockPick, tokensNeedingInfo, type CycleData, type Pick, type Picks } from "./strategies";
import { BOOKS, openPositions, paperDayPrefix, recordExit, recordRun, savePositions, type PaperPosition, type PaperReason, type PaperRun } from "./book";

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 200);
const sleep = (ms: number) => new Promise<void>((z) => setTimeout(z, ms));

/** What it reaches outside for; replaced in tests. */
const outside = {
  chain: (id: ChainId): ChainOps => chainOps(id, settings()),
  research,
  market: (ms: number): MarketState => usMarket(ms),
  blocked: async (id: ChainId): Promise<Set<string>> => new Set(Object.keys(await blocked(id))),
  poolInfo,
  liveBusy,
  now: () => Date.now(),
  /** How often it looks whether the live work is done, and the pause between two quotes. */
  waitMs: 2_000,
  quoteGapMs: 250,
};
export function setPaperDepsForTest(d: Partial<typeof outside>): void {
  Object.assign(outside, d);
}

/** One job at a time; a job that throws or takes too long is dropped and the next one runs. */
interface Signal {
  stop: boolean;
}
let queue: Promise<unknown> = Promise.resolve();
let reviewQueued = false;
function enqueue(name: string, ms: number, fn: (s: Signal) => Promise<void>): Promise<void> {
  const job = queue.then(async () => {
    const s: Signal = { stop: false };
    let t: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => {
      t = setTimeout(() => {
        s.stop = true;
        no(new Error(`stopped after ${Math.round(ms / 1000)}s`));
      }, ms);
      (t as { unref?: () => void }).unref?.();
    });
    try {
      await Promise.race([fn(s), late]);
    } catch (e) {
      console.warn(`[PAPER] ${name}: ${err(e)}`);
    } finally {
      clearTimeout(t);
    }
  });
  queue = job;
  return job;
}
/** Everything queued so far has ended (tests). */
export const paperIdle = () => queue.then(() => undefined);

/** Wait for the live work to end; false when it did not in time. */
async function liveDone(s: Signal, maxMs: number): Promise<boolean> {
  const until = Date.now() + maxMs;
  while (outside.liveBusy()) {
    if (s.stop || Date.now() > until) return false;
    await sleep(outside.waitMs);
  }
  return !s.stop;
}

/* ── After a live cycle ───────────────────────────────────────────────────── */

export function afterSelect(a: AfterSelect): Promise<void> {
  if (!paperOn()) return Promise.resolve();
  return enqueue(`${a.chain} cycle`, 12 * 60_000, (s) => runCycle(a, s));
}

async function runCycle(a: AfterSelect, s: Signal): Promise<void> {
  const cfg = paperConfig();
  const live = settings();
  const chain = outside.chain(a.chain);
  const at = new Date(outside.now());
  const market = outside.market(at.getTime());
  const run: PaperRun = { id: a.run?.id ?? `${at.toISOString()}-paper-${a.chain}`, at: at.toISOString(), chain: a.chain, data: "none", dataUsd: 0, bought: [], marketOpen: market.open, picks: [], notes: [], errors: [] };
  try {
    if (!chain.wallet()) {
      run.notes.push("wallet not configured: no quotes");
      return;
    }
    if (!(await liveDone(s, 5 * 60_000))) {
      run.notes.push("live work still running: skipped");
      return;
    }
    const stockList = market.open && chain.stocksAllowed ? (await chain.stocks().catch(() => ({ tokens: [] as Array<{ address: string; symbol: string }> }))).tokens : [];
    const majorList = live.majorTokens[a.chain] ?? [];
    let data = a.bought;
    if (data.length) run.data = "live";
    else {
      data = await buyData(chain, at, { stockList, majorList }, run);
      if (data.length) run.data = "paper";
    }
    const answer = (key: string) => {
      const b = data.find((x) => x.key === key && usable(x));
      return b ? b.json : null;
    };
    await chain.prepare?.();
    const d: CycleData = {
      runId: run.id,
      at,
      trending: answer("trending"),
      majorPrices: answer("major_prices"),
      majorList,
      netflow: answer("nansen_netflow"),
      stocks: answer("stocks"),
      stockList,
      infos: new Map(),
      marketOpen: market.open,
      blocked: await outside.blocked(a.chain),
    };
    for (const [k, name] of [["trending", "trending list"], ["majorPrices", "major token prices"], ["netflow", "netflow"], ["stocks", "stock prices"]] as const)
      if (d[k] === null && !(k === "stocks" && !market.open)) run.notes.push(`${name} not in this cycle's data`);
    // Pools of the majors and netflow tokens: the live cycle's token info, else GeckoTerminal's free API (not a purchase).
    for (const b of data) if (b.key.startsWith("token_info:") && usable(b)) {
      const t = (b.json as { data?: { attributes?: { address?: string } } })?.data?.attributes?.address;
      if (t) d.infos.set(chain.norm(t), b.json);
    }
    const missing = tokensNeedingInfo(d, chain, cfg).filter((t) => !d.infos.has(t));
    if (missing.length) {
      try {
        for (const [t, j] of await outside.poolInfo(chain, missing, s)) d.infos.set(t, j);
        const none = missing.filter((t) => !d.infos.has(t)).length;
        if (none) run.notes.push(`pool data not read for ${none} of ${missing.length} tokens`);
      } catch (e) {
        run.errors.push(`pool data: ${err(e)}`);
      }
    }
    const picks = pickAll(d, chain, live.filters, cfg);

    // One round trip a token at $25, shared by the strategies of this cycle.
    const trips = new Map<string, Sellability & { paused?: boolean }>();
    const trip = async (p: Pick) => {
      const have = trips.get(p.token);
      if (have) return have;
      if (!(await liveDone(s, 3 * 60_000))) throw new Error("live work still running");
      const x: Sellability & { paused?: boolean } = await chain.sellability(p.ref, cfg.buyUsd);
      if (s.stop) throw new Error("stopped");
      if (RATE_LIMITED.test([x.reason, ...x.tried.map((t) => t.reason)].join(" "))) await goSlow(outside.now(), cfg);
      if (x.ok && chain.tokenFacts && (await chain.tokenFacts(p.token))?.paused) Object.assign(x, { ok: false, paused: true, reason: "the issuer has paused the token" });
      trips.set(p.token, x);
      if (outside.quoteGapMs) await sleep(outside.quoteGapMs);
      return x;
    };
    const claude = a.run && a.run.decision.action === "buy" && a.run.decision.token ? { token: a.run.decision.token, symbol: a.run.decision.symbol } : null;
    const claudePicks: Picks = { order: claude ? [{ ...claude, ref: { address: claude.token, symbol: claude.symbol, name: null, decimals: null } }] : [], excluded: [] };
    for (const entry of [...TOKEN_ENTRIES, "stock"] as Entry[]) {
      if (s.stop) return;
      const p = entry === "claude" ? claudePicks : picks[entry];
      try {
        const got = await buyFor(entry, p, { chain, cfg, run, trip, at });
        if (entry === "stock" && got) await buyAllStocks(d, { chain, cfg, run, trip, at, filters: live.filters });
      } catch (e) {
        run.errors.push(`${entry}: ${err(e)}`);
      }
    }
  } catch (e) {
    run.errors.push(err(e));
  } finally {
    if (!s.stop) await recordRun(run);
    console.log(`[PAPER] ${chain.label} cycle: data ${run.data}, ${run.picks.filter((p) => p.boughtBy.length).length} of ${run.picks.length} strategies bought${run.errors.length ? `, ${run.errors.length} error(s)` : ""}`);
  }
}

interface BuyCtx {
  chain: ChainOps;
  cfg: PaperConfig;
  run: PaperRun;
  trip: (p: Pick) => Promise<Sellability>;
  at: Date;
}

const position = (combo: string, p: Pick, t: Sellability, c: BuyCtx): PaperPosition => ({
  combo,
  chain: c.chain.id,
  token: p.token,
  symbol: p.symbol,
  venue: t.venue,
  amount: t.tokenOut!,
  costUsd: c.cfg.buyUsd,
  gasUsd: c.cfg.gasUsdPerSwap[c.chain.id],
  openedAt: new Date(outside.now()).toISOString(),
  runId: c.run.id,
  last: null,
});

/**
 * One strategy's pick, bought by each of its exits that has room: the first token in the
 * strategy's order that none of them holds and whose round trip at $25 passes.
 */
async function buyFor(entry: Entry, p: Picks, c: BuyCtx): Promise<boolean> {
  const rec: PaperRun["picks"][number] = { entry, candidates: p.order.map((x) => x.token), picked: null, boughtBy: [], note: null, excluded: [...p.excluded] };
  c.run.picks.push(rec);
  const books = await Promise.all(COMBOS.filter((x) => x.entry === entry).map(async (x) => ({ id: x.id, open: await openPositions(x.id) })));
  // runner copies what current buys: it takes no part in the choice, so the other sets pick as they would without it.
  const runner = books.find((b) => b.id === `${entry}-runner`);
  const room = books.filter((b) => b !== runner && b.open.length < c.cfg.maxPositions);
  const full = books.filter((b) => b.open.length >= c.cfg.maxPositions).map((b) => b.id);
  if (full.length) rec.note = `full (${c.cfg.maxPositions} held): ${full.join(", ")}`;
  if (!room.length) return false;
  if (!p.order.length) {
    rec.note = [rec.note, entry === "claude" ? "Claude did not decide to buy" : "no token met the conditions"].filter(Boolean).join("; ");
    return false;
  }
  let tried = 0;
  for (const x of p.order) {
    if (room.some((b) => b.open.some((o) => o.chain === c.chain.id && o.token === x.token))) {
      rec.excluded.push({ symbol: x.symbol, token: x.token, reason: "already held" });
      continue;
    }
    if (tried++ >= c.cfg.entries.maxRoundTripsTried) break;
    const t = await c.trip(x);
    if (!t.ok || !t.tokenOut) {
      rec.excluded.push({ symbol: x.symbol, token: x.token, reason: t.reason.slice(0, 160) });
      continue;
    }
    rec.picked = { token: x.token, symbol: x.symbol };
    const current = room.some((b) => b.id === `${entry}-current`);
    const copies = runner && current && runner.open.length < c.cfg.maxPositions && !runner.open.some((o) => o.chain === c.chain.id && o.token === x.token);
    for (const b of copies ? [...room, runner] : room) {
      await savePositions(b.id, [...b.open, position(b.id, x, t, c)]);
      rec.boughtBy.push(b.id);
    }
    return true;
  }
  rec.note = [rec.note, "no candidate could be bought"].filter(Boolean).join("; ");
  return false;
}

/** The comparison for "stock": every eligible stock, bought when it buys one. */
async function buyAllStocks(d: CycleData, c: BuyCtx & { filters: ReturnType<typeof settings>["filters"] }): Promise<void> {
  const add: PaperPosition[] = [];
  for (const s of eligibleStocks(d, c.chain, c.filters)) {
    const p = stockPick(s);
    const t = await c.trip(p);
    if (t.ok && t.tokenOut) add.push(position(STOCK_ALL.id, p, t, c));
  }
  if (add.length) await savePositions(STOCK_ALL.id, [...(await openPositions(STOCK_ALL.id)), ...add]);
}

/**
 * Data for a cycle the live one bought nothing in: the trending list, the major tokens' and
 * the stocks' prices, and Smart Money netflow. Within TRADING_PAPER_DATA_DAILY_USD a chain
 * and day, and only while the wallet keeps its reserve and one live cycle's data.
 */
async function buyData(chain: ChainOps, at: Date, l: { stockList: Array<{ address: string; symbol: string }>; majorList: Array<{ address: string; symbol: string }> }, run: PaperRun): Promise<Bought[]> {
  const live = settings();
  const cg = coingeckoTrusted();
  const w = chain.wallet();
  if (!cg || !w) return [];
  const usdc = await chain.usdcBalance();
  const floor = chain.reserveUsdc + live.dataPerSelectUsd;
  if (usdc === null || usdc < floor) {
    run.notes.push(usdc === null ? "USDC balance not read: no data bought" : `USDC ${usdc.toFixed(2)} is below the $${chain.reserveUsdc} reserve and one live cycle's data: no data bought`);
    return [];
  }
  const base = chain.dataTarget(cg);
  const sm = smartMoneyConfig();
  const net = sm.enabled ? nansenTarget("netflow", nansenBodies.netflow(nansenChain(chain.id), sm.netflow.perPage), { network: base.network, payer: w.address }) : null;
  const list = [
    { key: "trending", target: trendingTarget(base, chain.network) },
    ...(l.majorList.length ? [{ key: "major_prices", target: stocksTarget(base, l.majorList.map((t) => t.address), chain.network) }] : []),
    ...(l.stockList.length ? [{ key: "stocks", target: stocksTarget(base, l.stockList.map((t) => t.address), chain.network) }] : []),
    ...(net ? [{ key: "nansen_netflow", target: net }] : []),
  ];
  const day = jstDay(at);
  const prefix = paperDayPrefix(chain.id);
  let left = paperDataDailyUsd() - (await state.getDay(day, prefix)).data_usd;
  let above = usdc - floor;
  const client = chain.x402Client(Math.max(0, Math.min(left, above)));
  if (!client) return [];
  const out: Bought[] = [];
  for (const x of list) {
    const most = Math.min(left, above);
    if (x.target.priceUsd > most + 1e-9) {
      run.notes.push(`${x.key} not bought: ${left <= above ? "the day's paper data budget" : "the wallet keeps its reserve and one live cycle's data"}`);
      continue;
    }
    try {
      const res = await outside.research([x], { client, perTriggerUsd: most, dailyLeftUsd: most, path: "trending-select" });
      const paid = res.spentUsd + res.pendingUsd;
      left -= paid;
      above -= paid;
      run.dataUsd = r6(run.dataUsd + paid);
      if (paid) await state.addDay(day, { data_usd: paid }, prefix);
      out.push(...res.bought);
      run.bought.push(...res.bought.map((b) => b.key));
    } catch (e) {
      run.errors.push(`${x.key}: ${err(e)}`);
    }
  }
  return out;
}

/**
 * Each token's info and top pools from GeckoTerminal's free public API: the same answer as
 * CoinGecko's token info, which the live cycle buys for its candidates only. Spaced for its
 * rate limit; a token it does not answer for is left out.
 */
async function poolInfo(chain: ChainOps, tokens: string[], s: Signal): Promise<Array<[string, unknown]>> {
  const out: Array<[string, unknown]> = [];
  for (const [i, t] of tokens.entries()) {
    for (let attempt = 0; attempt < 3 && !s.stop; attempt++) {
      if (i || attempt) await sleep(attempt ? 20_000 : 6_500);
      const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/${chain.network}/tokens/${t}?include=top_pools`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
      if (r?.ok) {
        out.push([t, await r.json()]);
        break;
      }
      if (r && r.status !== 429) break;
    }
  }
  return out;
}

/* ── After a live exit review ─────────────────────────────────────────────── */

const SLOW_KEY = "trading:paper:slow";
export const RATE_LIMITED = /\b429\b|rate.?limit|too many requests/i;
/** A quote API answered with its rate limit: reviews every slowEveryMin for a while. */
const goSlow = (nowMs: number, cfg: PaperConfig) => state.setString(SLOW_KEY, String(nowMs + cfg.review.slowForMin * 60_000), 86_400);
let lastReview = 0;
export function resetPaperForTest(): void {
  lastReview = 0;
  reviewQueued = false;
}

export function review(nowMs = Date.now()): Promise<void> {
  if (!paperOn() || reviewQueued) return Promise.resolve();
  reviewQueued = true;
  return enqueue("review", 4 * 60_000, async (s) => {
    try {
      await runReview(nowMs, s);
    } finally {
      reviewQueued = false;
    }
  });
}

/** The exit rule's settings in the live exitRule's terms. */
function rules(cfg: PaperConfig, exit: ExitName) {
  const t = exit === "short" ? cfg.exits.short : exit === "runner" ? cfg.exits.runner : cfg.exits.current;
  return {
    takeProfitPct: t.takeProfitPct,
    stopLossPct: t.stopLossPct,
    maxHoldMs: t.maxHoldH * 3_600_000,
    ...(t.lockFloorPct !== null ? { lockFloorPct: t.lockFloorPct } : {}),
    lockTriggerPct: t.lockTriggerPct,
    stockTakeProfitPct: cfg.exits.stock.takeProfitPct,
    stockStopLossPct: cfg.exits.stock.stopLossPct,
    stockMaxHoldDays: cfg.exits.stock.maxHoldTradingDays,
  };
}

/**
 * runner, once exitRule keeps the position: at checkH it is sold as current is unless it is up
 * minPct or more; from then on it is sold trailPct below the highest value since. Null = keep.
 */
export function runnerRule(p: { openedAt: string; runningSince?: string; peakUsd?: number }, valueUsd: number, pnlPct: number, x: PaperConfig["exits"]["runner"], nowMs: number): PaperReason | null {
  if (nowMs - Date.parse(p.openedAt) < x.checkH * 3_600_000) return null;
  if (!p.runningSince) {
    if (pnlPct < x.minPct) return "expiry";
    p.runningSince = new Date(nowMs).toISOString();
    p.peakUsd = valueUsd;
    return null;
  }
  p.peakUsd = Math.max(p.peakUsd ?? valueUsd, valueUsd);
  return valueUsd <= p.peakUsd * (1 - x.trailPct / 100) + 1e-9 ? "trailing_stop" : null;
}

async function runReview(nowMs: number, s: Signal): Promise<void> {
  const cfg = paperConfig();
  const books = new Map<string, PaperPosition[]>();
  for (const b of BOOKS) {
    const open = await openPositions(b.id);
    if (open.length) books.set(b.id, open);
  }
  const byToken = new Map<string, PaperPosition[]>();
  for (const list of books.values()) for (const p of list) byToken.set(`${p.chain}:${p.token}`, [...(byToken.get(`${p.chain}:${p.token}`) ?? []), p]);
  if (!byToken.size) return;
  // Slower while a quote API is at its limit, or when a chain holds too many different tokens.
  const count = (id: ChainId) => [...byToken.keys()].filter((k) => k.startsWith(`${id}:`)).length;
  const slowUntil = Number((await state.getString(SLOW_KEY)) ?? 0);
  const slow = nowMs < slowUntil || count("base") > cfg.review.slowTokensPerChain || count("solana") > cfg.review.slowTokensPerChain;
  if (slow && nowMs - lastReview < cfg.review.slowEveryMin * 60_000 - 30_000) return;
  lastReview = nowMs;

  const market = outside.market(nowMs);
  const limited = new Set<ChainId>();
  const oldest = (l: PaperPosition[]) => l.reduce((a, p) => (!p.last ? "" : p.last.at < a ? p.last.at : a), "9");
  let sold = 0;
  // The longest unquoted first, so a review cut short is made up for by the next.
  for (const list of [...byToken.values()].sort((a, b) => (oldest(a) < oldest(b) ? -1 : 1))) {
    const { chain: id, token } = list[0];
    if (limited.has(id)) continue;
    if (!(await liveDone(s, 90_000))) return;
    const chain = outside.chain(id);
    // One quote for all: the largest amount held, the others by the ratio of the amounts.
    const ref = list.reduce((a, p) => (BigInt(p.amount) > BigInt(a.amount) ? p : a));
    let q: Awaited<ReturnType<ChainOps["quoteBack"]>>;
    try {
      q = await chain.quoteBack(token, ref.amount, ref.venue ?? undefined);
    } catch (e) {
      q = { valueUsd: null, venue: null, error: err(e) };
    }
    if (s.stop) return;
    if (q.valueUsd === null && RATE_LIMITED.test(q.error ?? "")) {
      limited.add(id);
      await goSlow(nowMs, cfg);
    }
    // Sold only when the token can move (a paused Token-2022 cannot).
    let paused: boolean | null = null;
    for (const p of list) {
      const valueUsd = q.valueUsd === null ? null : r6((q.valueUsd * Number((BigInt(p.amount) * 1_000_000_000n) / BigInt(ref.amount))) / 1e9);
      const pnlPct = valueUsd === null ? null : Math.round((valueUsd / p.costUsd - 1) * 10_000) / 100;
      p.last = { at: new Date(nowMs).toISOString(), valueUsd: valueUsd ?? p.last?.valueUsd ?? null, pnlPct: pnlPct ?? p.last?.pnlPct ?? null, error: valueUsd === null ? (q.error ?? "no quote") : null };
      const exit = BOOKS.find((b) => b.id === p.combo)!.exit;
      const r = rules(cfg, exit);
      const stock = exit === "stock";
      if (r.lockTriggerPct !== null) Object.assign(p, lockAfter({ ...p, stock }, pnlPct, { lockTriggerPct: r.lockTriggerPct }, nowMs));
      const byRule: PaperReason | null = valueUsd === null ? null : exitRule({ openedAt: p.openedAt, stock, lockedAt: p.lockedAt }, pnlPct, r, nowMs, market);
      const why = byRule ?? (exit === "runner" && valueUsd !== null ? runnerRule(p, valueUsd, pnlPct!, cfg.exits.runner, nowMs) : null);
      if (!why || valueUsd === null) continue;
      if (paused === null) paused = chain.tokenFacts ? !!(await chain.tokenFacts(token).catch(() => null))?.paused : false;
      if (paused) continue;
      if (s.stop) return;
      const gasUsd = r6(p.gasUsd + cfg.gasUsdPerSwap[id]);
      const rest = books.get(p.combo)!.filter((x) => x !== p);
      books.set(p.combo, rest);
      // Off the book first: a crash between the two loses a record, never sells twice.
      await savePositions(p.combo, rest);
      await recordExit({ combo: p.combo, chain: id, token, symbol: p.symbol, runId: p.runId, openedAt: p.openedAt, at: new Date(nowMs).toISOString(), reason: why, costUsd: p.costUsd, proceedsUsd: valueUsd, gasUsd, pnlUsd: r6(valueUsd - p.costUsd - gasUsd), pnlPct: pnlPct! });
      sold++;
    }
    if (outside.quoteGapMs) await sleep(outside.quoteGapMs);
  }
  if (!s.stop) for (const [id, list] of books) await savePositions(id, list);
  console.log(`[PAPER] review: ${byToken.size} tokens quoted, ${sold} sold${slow || limited.size ? " (slow: quote limits)" : ""}`);
}
