/** 2026-12-30: the paper strategies — six ways to pick, two ways to sell, no money, not public. */
process.env.TRADING_DRY_RUN = "false";
process.env.TRADING_SOL_DRY_RUN = "false";
process.env.TRADING_TRIGGER_TOKEN = "test-token";
process.env.TRADING_MORPHO = "false";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import type { AddressInfo } from "net";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

import { MAJOR_TOKENS, settings, USDC, WETH } from "../trading/config";
import type { ChainOps } from "../trading/chains";
import type { Bought } from "../trading/research";
import type { SelectRun } from "../trading/select";
import { positions, setAfterLive, setSelectDepsForTest, tick, type Position } from "../trading/select";
import * as state from "../trading/state";
import { COMBOS, DEFAULT_PAPER, paperConfig } from "../trading/paper/config";
import { netflowRows, pickAll, type CycleData } from "../trading/paper/strategies";
import { allExits, allRuns, openPositions, paperKey, savePositions, type PaperExit, type PaperPosition } from "../trading/paper/book";
import { afterSelect, paperIdle, resetPaperForTest, review, setPaperDepsForTest } from "../trading/paper/engine";
import { results, runnerVsCurrent } from "../trading/paper/report";

const U = USDC.toLowerCase();
const NOW = new Date("2026-12-30T07:00:00Z");
const addr = (n: number) => `0x${String(n).padStart(40, "0")}`;
const [T1, T2, T3, T4, T5, T6] = [1, 2, 3, 4, 5, 6].map((n) => addr(n));
const [S1, S2] = ["0xb200000000000000000000000000000000000001", "0xb200000000000000000000000000000000000002"];
const AERO = MAJOR_TOKENS.base.find((t) => t.symbol === "AERO")!.address.toLowerCase();
const cbBTC = MAJOR_TOKENS.base.find((t) => t.symbol === "cbBTC")!.address.toLowerCase();

type P = { token: string; symbol: string; h1?: number | null; h6?: number | null; h24?: number | null; vol?: number; liq?: number; buys?: number | null; sells?: number | null; sus?: number; ageDays?: number };
const pool = (p: P) => ({
  id: `base_pool${p.token}`,
  type: "pool",
  attributes: {
    address: `0xpool${p.token.slice(-6)}`,
    name: `${p.symbol} / USDC`,
    reserve_in_usd: String(p.liq ?? 1_000_000),
    volume_usd: { h24: String(p.vol ?? 1_000_000) },
    pool_created_at: new Date(NOW.getTime() - (p.ageDays ?? 100) * 86_400_000).toISOString(),
    community_sus_report: p.sus ?? 0,
    base_token_price_usd: "2.5",
    market_cap_usd: "10000000",
    price_change_percentage: { h1: p.h1 === undefined ? "1" : p.h1, h6: p.h6 === undefined ? "1" : p.h6, h24: p.h24 === undefined ? "1" : p.h24 },
    transactions: { h24: { buys: p.buys === undefined ? 20 : p.buys, sells: p.sells === undefined ? 10 : p.sells } },
  },
  relationships: { base_token: { data: { id: `base_${p.token}` } }, quote_token: { data: { id: `base_${U}` } }, dex: { data: { id: "x" } } },
});
const included = (ps: P[]) => ps.map((p) => ({ id: `base_${p.token}`, type: "token", attributes: { address: p.token, symbol: p.symbol, name: p.symbol, decimals: 18 } }));
const trending = (ps: P[]) => ({ data: ps.map(pool), included: included(ps) });
const info = (p: P) => ({ data: { id: `base_${p.token}`, type: "token", attributes: { address: p.token, symbol: p.symbol, name: p.symbol, decimals: 18 } }, included: [pool(p)] });
const prices = (rows: Record<string, { chg: number | null; liq?: number; vol?: number }>) => ({
  data: {
    attributes: {
      token_prices: Object.fromEntries(Object.keys(rows).map((k) => [k, "10"])),
      h24_price_change_percentage: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.chg])),
      total_reserve_in_usd: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, String(v.liq ?? 900_000)])),
      h24_volume_usd: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, String(v.vol ?? 900_000)])),
      market_cap_usd: {},
    },
  },
});
const flowRow = (token: string, symbol: string, flow: number | null, cap: number | null) => ({ token_address: token, token_symbol: symbol, net_flow_24h_usd: flow, market_cap_usd: cap });

const swaps: unknown[] = [];
/** A Base-like chain: quotes come from `value` (USDC for the whole amount), and every swap attempt is recorded. */
function chain(o: { id?: "base" | "solana"; usdc?: number; lossy?: Set<string>; quote?: (token: string, amount: string) => { valueUsd: number | null; error?: string } | Promise<never>; quotes?: string[] } = {}): ChainOps {
  const id = o.id ?? "base";
  return {
    id, network: "base", label: id, usdc: U, quotes: new Set([U, WETH.toLowerCase()]), norm: (a: string) => a.toLowerCase(), prefix: id === "solana" ? "trading:sol" : "trading",
    explorerTx: (t: string) => t, reserveUsdc: 5, reserveNative: null,
    wallet: () => ({ id: "w", address: "0xw" }),
    usdcBalance: async () => o.usdc ?? 100,
    nativeBalance: async () => 1, tokenBalance: async () => null,
    x402Client: () => ({}) as never,
    dataTarget: (t: unknown) => t,
    sellability: async (t: { address: string; symbol: string }, usd: number) => {
      const bad = o.lossy?.has(t.address);
      return { token: t.address, symbol: t.symbol, ok: !bad, venue: "uniswap", testUsd: usd, tokenOut: "1000000", usdcBack: usd, lossPct: bad ? 3 : 0.2, routing: { buy: null, sell: null }, route: { buy: null, sell: null }, transferFeeBps: null, reason: bad ? "round trip loses 3% (limit 1.5%)" : "ok", tried: [] };
    },
    quoteBack: async (token: string, amount: string) => {
      o.quotes?.push(`${token}:${amount}`);
      const q = o.quote ? await o.quote(token, amount) : { valueUsd: 25 };
      return { venue: "uniswap", error: null, ...q };
    },
    swap: async (...a: unknown[]) => {
      swaps.push(a);
      return "no swaps in this test";
    },
    gasUsd: async () => 0,
    isStock: (t: { address: string }) => /^0xb2/.test(t.address),
    stocksAllowed: true,
    stocks: async () => ({ tokens: [{ address: S1, symbol: "AAAc" }, { address: S2, symbol: "BBBc" }], note: null }),
    venues: ["uniswap"],
  } as unknown as ChainOps;
}

const cycle = (o: Partial<CycleData> = {}): CycleData => ({ runId: "run-1", at: NOW, trending: null, majorPrices: null, majorList: MAJOR_TOKENS.base, netflow: null, stocks: null, stockList: [{ address: S1, symbol: "AAAc" }, { address: S2, symbol: "BBBc" }], infos: new Map(), marketOpen: true, blocked: new Set(), ...o });
const pick = (o: Partial<CycleData>) => pickAll(cycle(o), chain(), settings({}).filters, DEFAULT_PAPER);
const syms = (l: Array<{ symbol: string | null }>) => l.map((x) => x.symbol);

test("the settings: 19 sets, and the file says what the instructions say", () => {
  assert.equal(COMBOS.length, 19);
  assert.equal(new Set(COMBOS.map((c) => c.id)).size, 19);
  const { review: _r, ...c } = paperConfig();
  const { review: _d, ...d } = DEFAULT_PAPER;
  assert.deepEqual(c, d);
  assert.deepEqual([c.virtualUsd, c.buyUsd, c.maxPositions, c.minSells], [200, 25, 8, 20]);
});

test("flow: 24h inflow from $25,000, by inflow ÷ market cap; a missing value leaves the token out with the reason and no figure", () => {
  const ps: P[] = [{ token: T1, symbol: "BIG" }, { token: T2, symbol: "DENSE" }, { token: T3, symbol: "SMALL" }, { token: T4, symbol: "NOFLOW" }, { token: T5, symbol: "OVER" }, { token: S1, symbol: "AAAc" }];
  const netflow = { data: [flowRow(T1, "BIG", 900_123, 90e6), flowRow(T2, "DENSE", 30_123, 1e6), flowRow(T3, "SMALL", 24_999, 1e5), flowRow(T4, "NOFLOW", null, 1e6), flowRow(T5, "OVER", 5_000_123, 1e6), flowRow(T6, "NOPOOL", 77_123, 1e6), flowRow(S1, "AAAc", 60_123, 1e6)] };
  const { flow } = pick({ trending: trending(ps), netflow });
  assert.deepEqual(syms(flow.order), ["DENSE", "BIG"]);
  assert.deepEqual(Object.fromEntries(flow.excluded.map((x) => [x.symbol, x.reason])), {
    NOFLOW: "not in the answer: 24h netflow",
    OVER: "24h netflow above the market cap",
    NOPOOL: "no pool data (liquidity, volume, pool age)",
    AAAc: "tokenized stock",
  });
  assert.doesNotMatch(JSON.stringify(flow), /_?123\b|900123|30123/);
  // No cap in Nansen's row: CoinGecko's; neither: left out.
  const p = trending([{ token: T1, symbol: "A" }]);
  assert.deepEqual(syms(pick({ trending: p, netflow: { data: [flowRow(T1, "A", 50_000, null)] } }).flow.order), ["A"]);
  (p.data[0].attributes as { market_cap_usd: string | null }).market_cap_usd = null;
  assert.deepEqual(pick({ trending: p, netflow: { data: [flowRow(T1, "A", 50_000, null)] } }).flow.excluded.map((x) => x.reason), ["not in the answer: market cap"]);
  assert.equal(netflowRows({ data: [flowRow(U, "USDC", 1e6, 1e9)] }, chain()).length, 0);
});

test("trend: up in 1h, 6h and 24h, 24h below 30%, more buys than sells; by 24h volume ÷ liquidity", () => {
  const ps: P[] = [
    { token: T1, symbol: "SLOW", vol: 1e6, liq: 1e6 },
    { token: T2, symbol: "BUSY", vol: 5e6, liq: 1e6, h24: 29.9 },
    { token: T3, symbol: "SURGE", vol: 9e6, h24: 30 },
    { token: T4, symbol: "DOWN6H", vol: 9e6, h6: -0.1 },
    { token: T5, symbol: "SOLD", vol: 9e6, buys: 10, sells: 10 },
    { token: T6, symbol: "NOH6", vol: 9e6, h6: null },
    { token: addr(7), symbol: "THIN", vol: 9e6, liq: 1000 },
    { token: addr(8), symbol: "NOTX", vol: 9e6, buys: null },
  ];
  const { trend } = pick({ trending: trending(ps) });
  assert.deepEqual(syms(trend.order), ["BUSY", "SLOW"]);
  assert.deepEqual(trend.excluded.map((x) => [x.symbol, x.reason]), [["NOH6", "not in the answer: 6h change"], ["NOTX", "not in the answer: buys"]]);
});

test("rebound: down 8% or more over 24h and up in the last hour; by the last hour", () => {
  const ps: P[] = [{ token: T1, symbol: "A", h24: -8, h1: 0.5 }, { token: T2, symbol: "B", h24: -20, h1: 3 }, { token: T3, symbol: "C", h24: -7.9, h1: 9 }, { token: T4, symbol: "D", h24: -30, h1: 0 }, { token: T5, symbol: "E", h24: -30, h1: null }];
  const { rebound } = pick({ trending: trending(ps) });
  assert.deepEqual(syms(rebound.order), ["B", "A"]);
  assert.deepEqual(rebound.excluded.map((x) => [x.symbol, x.reason]), [["E", "not in the answer: 1h change"]]);
  // Netflow tokens and majors count too, once their pool is known.
  const m = pick({ majorPrices: prices({ [AERO]: { chg: -9 } }), infos: new Map([[AERO, info({ token: AERO, symbol: "AERO", h24: -9, h1: 2 })]]) });
  assert.deepEqual(syms(m.rebound.order), ["AERO"]);
});

test("major: up 2% or more over 24h, by the 24h change; one failing the filters is left out", () => {
  const infos = new Map([[AERO, info({ token: AERO, symbol: "AERO" })], [cbBTC, info({ token: cbBTC, symbol: "cbBTC" })], [WETH.toLowerCase(), info({ token: WETH.toLowerCase(), symbol: "WETH", liq: 10 })]]);
  const { major } = pick({ majorPrices: prices({ [AERO]: { chg: 2 }, [cbBTC]: { chg: 4 }, [WETH.toLowerCase()]: { chg: 9 } }), infos });
  assert.deepEqual(syms(major.order), ["cbBTC", "AERO"]);
  const why = Object.fromEntries(major.excluded.map((x) => [x.symbol, x.reason]));
  assert.match(why.WETH, /liquidity \$10 < /);
  assert.equal(why.VIRTUAL, "not in the answer: 24h change");
});

test("stock: up over 24h while the US market is open; none while it is closed", () => {
  const stocks = prices({ [S1]: { chg: 1 }, [S2]: { chg: 3 } });
  assert.deepEqual(syms(pick({ stocks }).stock.order), ["BBBc", "AAAc"]);
  assert.deepEqual(syms(pick({ stocks, marketOpen: false }).stock.order), []);
  const r = pick({ stocks: prices({ [S1]: { chg: null }, [S2]: { chg: -1 } }) }).stock;
  assert.deepEqual([syms(r.order), r.excluded.map((x) => x.reason)], [[], ["not in the answer: 24h change"]]);
});

test("random: the same cycle id gives the same order; stocks and filtered tokens are never in it", () => {
  const ps: P[] = [...Array(12)].map((_, i) => ({ token: addr(100 + i), symbol: `R${i}` }));
  const all = trending([...ps, { token: S1, symbol: "AAAc" }, { token: T1, symbol: "SUS", sus: 3 }]);
  const order = (runId: string) => syms(pick({ runId, trending: all }).random.order);
  assert.deepEqual(order("run-1"), order("run-1"));
  assert.equal(order("run-1").length, 12);
  const firsts = new Set([...Array(30)].map((_, i) => order(`run-${i}`)[0]));
  assert.ok(firsts.size > 5, "another id draws another token");
  assert.ok(![...order("x")].some((s) => s === "AAAc" || s === "SUS"));
});

test("a token blocked, reported or outside the pool-age, liquidity and volume floors is in no strategy", () => {
  const ps: P[] = [{ token: T1, symbol: "SUS", sus: 1 }, { token: T2, symbol: "NEW", ageDays: 0 }, { token: T3, symbol: "BLOCKED" }, { token: T4, symbol: "QUIET", vol: 1 }];
  const r = pick({ trending: trending(ps), blocked: new Set([T3]), netflow: { data: ps.map((p) => flowRow(p.token, p.symbol, 50_000, 1e6)) } });
  for (const [k, v] of Object.entries(r)) assert.deepEqual(v.order, [], k);
});

/* ── The engine ───────────────────────────────────────────────────────────── */

const bought = (key: string, json: unknown): Bought => ({ key, json, body: JSON.stringify(json), record: { host: "pro-api.coingecko.com", verdict: "as_described", http_status: 200 } as never });
const run = (id: string, buy?: { token: string; symbol: string }) => ({ id, decision: { action: buy ? "buy" : "none", token: buy?.token ?? null, symbol: buy?.symbol ?? null } }) as unknown as SelectRun;
let paid: string[] = [];
function setup(o: Parameters<typeof chain>[0] & { open?: boolean; now?: number; market?: boolean } = {}) {
  state.resetMemoryState();
  resetPaperForTest();
  swaps.length = 0;
  paid = [];
  let now = o.now ?? NOW.getTime();
  setPaperDepsForTest({
    chain: (id) => chain({ ...o, id }),
    market: () => ({ open: o.open ?? false, reason: "", nyDate: "2026-12-30" }),
    blocked: async () => new Set(),
    poolInfo: async (_c, tokens) => tokens.filter((t) => t === AERO).map((t) => [t, info({ token: t, symbol: "AERO", h24: 5 })]),
    liveBusy: () => false,
    now: () => now,
    waitMs: 1,
    quoteGapMs: 0,
    research: (async (list: Array<{ key: string; target: { priceUsd: number } }>) => {
      paid.push(...list.map((x) => x.key));
      const usd = list.reduce((a, x) => a + x.target.priceUsd, 0);
      const answers: Record<string, unknown> = { trending: trending([{ token: T1, symbol: "TRND" }]), major_prices: prices({ [AERO]: { chg: 5 } }), nansen_netflow: { data: [flowRow(T1, "TRND", 50_000, 1e6)] }, stocks: prices({ [S1]: { chg: 1 }, [S2]: { chg: -1 } }) };
      return { bought: list.map((x) => bought(x.key, answers[x.key])), spentUsd: usd, pendingUsd: 0, skipped: [] };
    }) as never,
  });
  return { set: (ms: number) => (now = ms) };
}
const live = [bought("trending", trending([{ token: T1, symbol: "TRND" }, { token: T2, symbol: "DIP", h24: -10, h1: 2 }])), bought("major_prices", prices({ [AERO]: { chg: 5 } })), bought("nansen_netflow", { data: [flowRow(T1, "TRND", 50_000, 1e6)] })];
const books = async () => Object.fromEntries(await Promise.all(COMBOS.map(async (c) => [c.id, (await openPositions(c.id)).map((p) => p.symbol)])));

test("the live cycle's data is used, not bought again; each pick is bought by both exits at the same time; claude copies Claude's buy", async () => {
  setup();
  await afterSelect({ chain: "base", run: run("r1", { token: T2, symbol: "DIP" }), bought: live });
  assert.deepEqual(paid, []);
  const b = await books();
  assert.deepEqual(b["flow-current"], ["TRND"]);
  assert.deepEqual(b["flow-short"], ["TRND"]);
  assert.deepEqual(b["trend-current"], ["TRND"]);
  assert.deepEqual(b["rebound-short"], ["DIP"]);
  assert.deepEqual(b["major-current"], ["AERO"]);
  assert.deepEqual(b["claude-current"], ["DIP"]);
  assert.deepEqual(b["random-current"], b["random-short"]);
  assert.equal(b["random-current"].length, 1);
  assert.deepEqual(b.stock, [], "the US market is closed");
  const [x, y] = [(await openPositions("flow-current"))[0], (await openPositions("flow-short"))[0]];
  assert.deepEqual([x.openedAt, x.amount, x.costUsd], [y.openedAt, y.amount, 25]);
  const r = (await allRuns())[0];
  assert.equal(r.data, "live");
  assert.equal(r.dataUsd, 0);
  assert.equal(r.picks.length, 7);
  assert.doesNotMatch(JSON.stringify(r), /50000|50_000/, "no netflow figure in the record");
  // A second cycle does not buy what is held again.
  await afterSelect({ chain: "base", run: run("r2"), bought: live });
  assert.equal((await openPositions("flow-current")).length, 1);
  assert.match((await allRuns())[0].picks.find((p) => p.entry === "claude")!.note!, /Claude did not decide to buy/);
  assert.equal(swaps.length, 0);
});

test("a full book does not buy; the round trip limit applies; the next candidate is taken", async () => {
  setup({ lossy: new Set([T1]) });
  const full = [...Array(8)].map((_, i) => ({ combo: "rebound-short", chain: "base", token: addr(900 + i), symbol: `F${i}`, venue: "uniswap", amount: "1", costUsd: 25, gasUsd: 0, openedAt: NOW.toISOString(), runId: "r", last: null }) as PaperPosition);
  await savePositions("rebound-short", full);
  await afterSelect({ chain: "base", run: run("r1"), bought: live });
  assert.equal((await openPositions("rebound-short")).length, 8);
  assert.equal((await openPositions("rebound-current")).length, 1, "the other exit still buys");
  const p = (await allRuns())[0].picks.find((x) => x.entry === "flow")!;
  assert.equal(p.picked, null);
  assert.deepEqual(p.excluded.map((x) => x.reason), ["round trip loses 3% (limit 1.5%)"]);
});

test("no live data: the trending list, major prices, netflow, and stocks while the market is open are bought, within $0.50 a day and the wallet's floor", async () => {
  setup();
  await afterSelect({ chain: "base", run: run("r1"), bought: [] });
  assert.deepEqual(paid, ["trending", "major_prices", "nansen_netflow"]);
  assert.equal((await allRuns())[0].data, "paper");
  assert.ok(Math.abs((await allRuns())[0].dataUsd - 0.06) < 1e-9);
  // The live budget's counter is not touched.
  const day = "2026-12-30";
  assert.equal((await state.getDay(day)).data_usd, 0);
  assert.ok(Math.abs((await state.getDay(day, "trading:paper:base")).data_usd - 0.06) < 1e-9);

  setup({ open: true });
  await afterSelect({ chain: "base", run: run("r1"), bought: [] });
  assert.deepEqual(paid, ["trending", "major_prices", "stocks", "nansen_netflow"]);
  assert.deepEqual((await books()).stock, ["AAAc"]);
  assert.deepEqual((await openPositions("stock-all")).map((p) => p.symbol), ["AAAc", "BBBc"], "the comparison buys every eligible stock");

  // $0.47 spent today: the netflow ($0.05) no longer fits.
  setup();
  await state.addDay(day, { data_usd: 0.47 }, "trading:paper:base");
  await afterSelect({ chain: "base", run: run("r1"), bought: [] });
  assert.deepEqual(paid, ["trending", "major_prices"]);

  // Below the $5 reserve and the live cycle's $0.30: nothing.
  setup({ usdc: 5.29 });
  await afterSelect({ chain: "solana", run: run("r1"), bought: [] });
  assert.deepEqual(paid, []);
  assert.match((await allRuns())[0].notes.join(" "), /USDC 5\.29 is below the \$5 reserve and one live cycle's data/);
  setup({ usdc: 5.32 });
  await afterSelect({ chain: "solana", run: run("r1"), bought: [] });
  assert.deepEqual(paid, ["trending", "major_prices"], "never below the floor");
});

test("one buy, two exits: short takes +5%, current goes on to its profit lock; one quote is shared", async () => {
  let pct = 6;
  const quotes: string[] = [];
  setup({ quotes, quote: (_t, amount) => ({ valueUsd: (25 * (1 + pct / 100) * Number(amount)) / 1_000_000 }) });
  await afterSelect({ chain: "base", run: run("r1", { token: T2, symbol: "DIP" }), bought: [] });
  for (const id of COMBOS.map((c) => c.id)) if (!id.startsWith("claude")) await savePositions(id, []);
  const t0 = NOW.getTime();
  await review(t0 + 300_000);
  assert.equal(quotes.length, 1, "both positions valued with one quote");
  assert.deepEqual((await allExits()).map((x) => [x.combo, x.reason, x.pnlPct]), [["claude-short", "take_profit", 6]]);
  const e = (await allExits())[0];
  assert.ok(Math.abs(e.pnlUsd - (26.5 - 25 - 0.006)) < 1e-9, "gas of both legs in the P&L");
  pct = 12;
  await review(t0 + 600_000);
  await review(t0 + 900_000);
  assert.ok((await openPositions("claude-current"))[0].lockedAt);
  pct = 5;
  await review(t0 + 1_200_000);
  assert.deepEqual((await allExits()).map((x) => [x.combo, x.reason]), [["claude-runner", "profit_lock"], ["claude-current", "profit_lock"], ["claude-short", "take_profit"]]);
});

test("different amounts of a token share a quote by their ratio; −5% stops both, 12h and 48h expire, stocks use +5/−3 and hours", async () => {
  const mk = (combo: string, token: string, amount: string, hoursAgo: number): PaperPosition => ({ combo, chain: "base", token, symbol: "X", venue: "uniswap", amount, costUsd: 25, gasUsd: 0.003, openedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(), runId: "r", last: null });
  const quotes: string[] = [];
  const s = { ...{ quotes }, quote: () => ({ valueUsd: 25 }) };
  setup(s);
  await savePositions("trend-short", [mk("trend-short", T1, "1000", 13)]);
  await savePositions("trend-current", [mk("trend-current", T1, "940", 13), mk("trend-current", T3, "5", 48)]);
  await review(NOW.getTime());
  assert.equal(quotes.filter((q) => q.startsWith(T1)).join(), `${T1}:1000`);
  assert.deepEqual(Object.fromEntries((await allExits()).map((x) => [`${x.combo}:${x.token.slice(-1)}`, [x.reason, x.proceedsUsd]])), { "trend-short:1": ["expiry", 25], "trend-current:1": ["stop_loss", 23.5], "trend-current:3": ["expiry", 25] });
  // A stock at −3% is sold even while the market is closed; at +5% only while it is open.
  for (const [v, open, why] of [[24.25, false, ["stop_loss"]], [26.25, false, []], [26.25, true, ["take_profit"]]] as Array<[number, boolean, string[]]>) {
    setup({ open, quote: () => ({ valueUsd: v }) });
    await savePositions("stock", [mk("stock", S1, "1", 1)]);
    await review(NOW.getTime());
    assert.deepEqual((await allExits()).map((x) => x.reason), why, `${v} ${open}`);
  }
});

test("runner: like current until 48h; up 2% or more it is kept until 5% below its peak since, 7 days at most", async () => {
  const H = 3_600_000;
  const t0 = NOW.getTime();
  let v = 25;
  const start = async (combo = "major-runner") => {
    setup({ quote: () => ({ valueUsd: v }) });
    await savePositions(combo, [{ combo, chain: "base", token: T1, symbol: "X", venue: "uniswap", amount: "1", costUsd: 25, gasUsd: 0, openedAt: NOW.toISOString(), runId: "r", last: null }]);
  };
  const at = async (h: number, value: number) => {
    v = value;
    await review(t0 + h * H);
    return (await allExits())[0]?.reason ?? null;
  };
  await start();
  assert.equal(await at(48, 25.49), "expiry", "+1.96% at 48h");
  await start();
  assert.equal(await at(47.9, 25), null);
  assert.equal(await at(48, 25.5), null, "+2% is kept");
  assert.equal(await at(60, 27), null);
  assert.equal(await at(61, 25.66), null, "4.96% below the peak");
  assert.equal(await at(62, 25.65), "trailing_stop");
  await start();
  assert.equal(await at(48, 26), null);
  assert.equal(await at(167.9, 26), null);
  assert.equal(await at(168, 26), "expiry");
  await start();
  assert.equal(await at(48, 26), null);
  assert.equal(await at(49, 30), "take_profit");
  await start();
  assert.equal(await at(10, 23.75), "stop_loss");
  await start("major-current");
  assert.equal(await at(48, 26), "expiry", "current is as before");
});

test("runner buys what current buys, and does not change what the other sets pick; the pairs are compared", async () => {
  setup();
  await afterSelect({ chain: "base", run: run("r1", { token: T2, symbol: "DIP" }), bought: live });
  assert.deepEqual((await books())["rebound-runner"], ["DIP"]);
  // current has sold it, runner still holds it: current buys it again, runner does not.
  for (const id of ["rebound-current", "rebound-short"]) await savePositions(id, []);
  await afterSelect({ chain: "base", run: run("r2"), bought: live });
  assert.deepEqual([(await books())["rebound-current"], (await books())["rebound-runner"]], [["DIP"], ["DIP"]]);
  assert.equal((await openPositions("rebound-runner"))[0].runId, "r1");
  const x = (combo: string, runId: string, pnlUsd: number) => ({ combo, runId, pnlUsd, chain: "base", token: T1 }) as PaperExit;
  const v = runnerVsCurrent([x("flow-runner", "a", 2), x("flow-current", "a", 0.5), x("flow-current", "b", 9), x("flow-short", "a", 1)]);
  assert.deepEqual(v[0], { entry: "flow", pairs: 1, runnerUsd: 2, currentUsd: 0.5, diffUsd: 1.5 });
});

test("the sets' stores do not mix, and the live stores are untouched", async () => {
  setup({ quote: () => ({ valueUsd: 20 }) });
  assert.equal(new Set(COMBOS.map((c) => paperKey(c.id))).size, 19);
  const livePos = { token: T1, symbol: "LIVE", amount: "1", costUsd: 50, openedAt: NOW.toISOString() } as unknown as Position;
  await state.hashSet("trading:positions:live", T1, livePos);
  await afterSelect({ chain: "base", run: run("r1"), bought: live });
  await savePositions("flow-current", []);
  assert.equal((await openPositions("flow-short")).length, 1);
  await review(NOW.getTime() + 300_000);
  assert.ok((await allExits()).length > 5);
  assert.deepEqual(await state.hashGetAll("trading:positions:live"), { [T1]: livePos });
  assert.deepEqual(await state.hashGetAll("trading:positions:paper"), {});
  for (const k of ["select_runs", "exit_runs", "perf_selects", "perf_exits"]) assert.deepEqual(await state.listRange(k), [], k);
  assert.equal(swaps.length, 0, "chain.swap is never called");
});

test("a rate limit slows the reviews to every 15 minutes, and the chain's other tokens wait", async () => {
  const quotes: string[] = [];
  setup({ quotes, quote: () => ({ valueUsd: null, error: "kyber: [KYBER] HTTP 429 too many requests" }) });
  const mk = (token: string): PaperPosition => ({ combo: "trend-short", chain: "base", token, symbol: "X", venue: "uniswap", amount: "1", costUsd: 25, gasUsd: 0, openedAt: NOW.toISOString(), runId: "r", last: null });
  await savePositions("trend-short", [mk(T1), mk(T2)]);
  const t = NOW.getTime();
  await review(t);
  assert.equal(quotes.length, 1);
  await review(t + 5 * 60_000);
  await review(t + 10 * 60_000);
  assert.equal(quotes.length, 1);
  await review(t + 15 * 60_000);
  assert.equal(quotes.length, 2);
  assert.equal((await openPositions("trend-short")).length, 2, "nothing is sold without a quote");
});

test("TRADING_PAPER_STRATEGIES=false stops both", async () => {
  setup();
  process.env.TRADING_PAPER_STRATEGIES = "false";
  try {
    await afterSelect({ chain: "base", run: run("r1"), bought: live });
    await review(NOW.getTime());
    assert.deepEqual(await allRuns(), []);
  } finally {
    delete process.env.TRADING_PAPER_STRATEGIES;
  }
});

/* ── Beside the live work ─────────────────────────────────────────────────── */

test("an error or a hang on the paper side does not stop the live exit review and cycles", async () => {
  setup();
  process.env.TRADING_CHAINS = "base,solana";
  const sold: string[] = [];
  setSelectDepsForTest({
    market: () => ({ open: false, reason: "closed", nyDate: "2026-12-30" }),
    chain: (id) => ({ ...chain({ id }), wallet: () => (id === "base" ? { id: "w", address: "0xw" } : null), quoteBack: async () => ({ valueUsd: 40, venue: "uniswap", error: null }), swap: async () => (sold.push(id), { side: "sell", usd: 50, dryRun: false, circle: { txHash: "0x1" }, receipt: { ok: true, amountOut: "40000000" } }) }) as unknown as ChainOps,
  });
  for (const [i, bad] of [() => { throw new Error("boom"); }, async () => { throw new Error("boom"); }, () => new Promise<void>(() => undefined)].entries()) {
    await state.hashSet("trading:positions:live", T1, { chain: "base", token: T1, symbol: "LIVE", decimals: 18, pool: "", source: "trending", venue: "uniswap", dryRun: false, amount: "1", costUsd: 50, gasUsd: 0, openedAt: NOW.toISOString(), runId: "r", last: null });
    const seen: string[] = [];
    setAfterLive({ select: (a) => (seen.push(a.chain), (bad as () => Promise<void>)()), review: bad as () => Promise<void> });
    const before = (await state.listRange("select_runs")).length;
    // A sale is stamped with the real time, so the ticks run from it too.
    await tick(Date.now() + (i + 1) * 4 * 3_600_000);
    assert.equal(sold.length, i + 1, "the live position was sold");
    assert.equal((await positions(false)).length, 0);
    assert.equal((await state.listRange("select_runs")).length - before, 2, "both chains' cycles finished");
    assert.deepEqual(seen, ["base", "solana"]);
  }
  setAfterLive({});
  // Errors inside a paper job end there too.
  setPaperDepsForTest({ chain: () => { throw new Error("no chain"); } });
  await afterSelect({ chain: "base", run: run("r1"), bought: live });
  await review(NOW.getTime());
  await paperIdle();
});

test("the paper work waits while live work is running", async () => {
  const quotes: string[] = [];
  setup({ quotes });
  let busy = true;
  setPaperDepsForTest({ liveBusy: () => busy });
  await savePositions("trend-short", [{ combo: "trend-short", chain: "base", token: T1, symbol: "X", venue: "uniswap", amount: "1", costUsd: 25, gasUsd: 0, openedAt: NOW.toISOString(), runId: "r", last: null }]);
  const r = review(NOW.getTime());
  await new Promise((z) => setTimeout(z, 30));
  assert.equal(quotes.length, 0);
  busy = false;
  await r;
  assert.equal(quotes.length, 1);
});

/* ── Results ──────────────────────────────────────────────────────────────── */

test("results: the P&L, without the best trade, against random; marked only when all four conditions hold", () => {
  const x = (combo: string, pnlUsd: number): PaperExit => ({ combo, chain: "base", token: T1, symbol: "X", runId: "r", openedAt: "", at: "", reason: pnlUsd > 0 ? "take_profit" : "stop_loss", costUsd: 25, proceedsUsd: 25 + pnlUsd, gasUsd: 0, pnlUsd, pnlPct: pnlUsd * 4 });
  const exits = [...Array(20).fill(0).map(() => x("trend-short", 0.5)), ...Array(19).fill(0).map(() => x("flow-short", 0.5)), ...Array(20).fill(0).map((_, i) => x("major-short", i ? -0.1 : 5)), ...Array(20).fill(0).map(() => x("rebound-short", 0.1)), x("random-short", 0.2)];
  const open = new Map([["trend-short", [{ combo: "trend-short", chain: "base", token: T2, symbol: "Y", venue: null, amount: "1", costUsd: 25, gasUsd: 0.003, openedAt: "", runId: "r", last: { at: "", valueUsd: 26, pnlPct: 4 } } as PaperPosition]]]);
  const { combos } = results(exits, open, DEFAULT_PAPER);
  assert.equal(combos.length, 19);
  const of = (id: string) => combos.find((c) => c.combo === id)!;
  assert.deepEqual([of("trend-short").realizedUsd, of("trend-short").unrealizedUsd, of("trend-short").pnlWithoutBestUsd], [10, 0.994, 10]);
  assert.deepEqual([of("trend-short").wins, of("trend-short").losses, of("trend-short").byReason, of("trend-short").vsBaselineUsd], [20, 0, { take_profit: 20 }, 0.3]);
  assert.deepEqual(combos.filter((c) => c.candidate).map((c) => c.combo), ["trend-short"]);
  assert.equal(of("flow-short").conditions.sells, false, "19 sells");
  assert.equal(of("major-short").conditions.positiveWithoutBest, false, "one lucky trade");
  assert.equal(of("rebound-short").conditions.aboveBaseline, false, "below random");
  assert.equal(of("random-short").candidate, false);
  assert.equal(of("stock").baseline, "stock-all");
});

test("GET /api/trading/paper needs the token; no open endpoint carries a paper record", async () => {
  setup();
  await afterSelect({ chain: "base", run: run("r1"), bought: [bought("trending", trending([{ token: T1, symbol: "PAPERONLY" }]))] });
  setSelectDepsForTest({ chain: (id) => ({ ...chain({ id }), wallet: () => null }) as ChainOps });
  // The module itself, which server.ts reads createServer from (the import above is a read-only view).
  const realHttp = require("http") as { createServer: unknown };
  const make = http.createServer;
  let srv!: http.Server;
  realHttp.createServer = (...a: unknown[]) => (srv = (make as (...x: unknown[]) => http.Server)(...a));
  process.env.PORT = "0";
  const { startHttpServer } = await import("../server");
  try {
    startHttpServer();
    if (!srv.listening) await new Promise((z) => srv.once("listening", z));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const get = async (p: string, headers: Record<string, string> = {}) => {
      const r = await fetch(base + p, { headers, signal: AbortSignal.timeout(20_000) });
      return { status: r.status, body: await r.text() };
    };
    assert.equal((await get("/api/trading/paper")).status, 401);
    assert.equal((await get("/api/trading/paper", { Authorization: "Bearer wrong-toke" })).status, 401);
    const ok = await get("/api/trading/paper", { Authorization: "Bearer test-token" });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).combos.length, 19);
    assert.match(ok.body, /PAPERONLY/);
    const open = ["/", "/decisions", "/api/decisions", "/decisions/feed.json", "/decisions/feed.xml", "/api/trading/status", "/api/trading/health", "/api/events", "/api/trading/performance", "/api/trading/smart-money-stats"];
    for (const [i, r] of (await Promise.all(open.map((p) => get(p).catch((e) => ({ status: 0, body: String(e) }))))).entries()) assert.doesNotMatch(r.body, /PAPERONLY|flow-short|paper_runs|trading:paper/, open[i]);
  } finally {
    realHttp.createServer = make;
    srv?.closeAllConnections?.();
    srv?.close();
  }
});
