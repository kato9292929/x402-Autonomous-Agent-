/** V2: trending pools → filters → sellability → Claude's pick → positions and exits, and the token ledger. */
process.env.TRADING_NANSEN = "false";
process.env.TRADING_TRENDING = "true"; // these tests cover the trending path
process.env.TRADING_MAJORS = "false"; // the major tokens have their own tests (trading-majors.test.ts)
process.env.TRADING_CITE_NONPRICE = "false"; // trending tokens have no EDINET402 filings and Nansen is off here
import { test } from "node:test";
import { claimFrom } from "./cite-helper";
import assert from "node:assert/strict";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
process.env.CIRCLE_EVM_WALLET_ID = "w-1";
process.env.CIRCLE_EVM_WALLET_ADDRESS = "0xAE7C34B72D0f49605ee2448C5f0D0eCFB4fcfeC8";
process.env.CIRCLE_API_KEY = "test";
process.env.CIRCLE_ENTITY_SECRET = "00".repeat(32);
process.env.UNISWAP_API_KEY = "test";

import { filterPools, parseTrending, sellability, trendingTarget, tokenInfoTarget, coingeckoBase } from "../trading/trending";
import { pick, type Candidate } from "../trading/pick";
import { exitRule, exitReview, positions, type Position } from "../trading/select";
import { settings, USDC, WETH } from "../trading/config";
import * as state from "../trading/state";
import { buildTokenLedger } from "../store/event-ledger";

const NOW = new Date("2026-12-06T12:00:00Z");
const tok = (a: string) => `base_${a}`;
const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const C = "0x" + "c".repeat(40);
const CBBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";

const pool = (addr: string, base: string, quote: string, o: Partial<{ reserve: string; vol: string; created: string; sus: number | undefined }> = {}) => ({
  id: `base_${addr}`,
  type: "pool",
  attributes: {
    address: addr,
    name: "X / USDC",
    pool_created_at: o.created ?? "2026-11-01T00:00:00Z",
    reserve_in_usd: o.reserve ?? "500000",
    volume_usd: { h24: o.vol ?? "1000000" },
    price_change_percentage: { h1: "2.5", h24: "10" },
    base_token_price_usd: "0.5",
    ...(o.sus === undefined ? {} : { community_sus_report: o.sus, sentiment_vote_positive_percentage: 50, sentiment_vote_negative_percentage: 0 }),
  },
  relationships: { base_token: { data: { id: tok(base), type: "token" } }, quote_token: { data: { id: tok(quote), type: "token" } }, dex: { data: { id: "uniswap-v3-base", type: "dex" } } },
});
const token = (a: string, sym: string) => ({ id: tok(a), type: "token", attributes: { address: a, symbol: sym, name: sym, decimals: 18 } });

const trendingJson = {
  data: [
    pool("0x01", A, USDC.toLowerCase(), { sus: 0 }), // passes
    pool("0x02", A, WETH, { sus: 0 }), // duplicate token
    pool("0x03", B, CBBTC, { sus: 0 }), // quote cbBTC
    pool("0x04", C, USDC.toLowerCase(), { sus: 2, reserve: "50000" }), // sus + liquidity
    pool("0x05", B, WETH, { sus: 0, created: "2026-12-06T00:00:00Z", vol: "1000" }), // age + volume
    pool("0x06", C, WETH, {}), // no community data
  ],
  included: [token(A, "AAA"), token(B, "BBB"), token(C, "CCC"), token(USDC.toLowerCase(), "USDC"), token(WETH, "WETH"), token(CBBTC, "cbBTC")],
};

test("parseTrending reads CoinGecko's JSON:API body in rank order", () => {
  const ps = parseTrending(trendingJson, NOW);
  assert.equal(ps.length, 6);
  assert.equal(ps[0].rank, 1);
  assert.equal(ps[0].base.symbol, "AAA");
  assert.equal(ps[0].quote.symbol, "USDC");
  assert.equal(ps[0].network, "base");
  assert.equal(ps[0].reserveUsd, 500000);
  assert.equal(ps[0].susReports, 0);
  assert.equal(ps[5].susReports, null);
  assert.equal(ps[4].ageH, 12);
});

test("filterPools: every condition evaluated and counted; no community data fails", () => {
  const f = filterPools(parseTrending(trendingJson, NOW), settings({}).filters);
  assert.deepEqual(f.passed.map((p) => p.base.symbol), ["AAA"]);
  // 0x02 repeats A, which passed in 0x01; 0x05 repeats B, whose 0x03 failed on its quote token: not a duplicate.
  assert.equal(f.counts.duplicate_token, 1);
  assert.equal(f.counts.quote_token, 1);
  assert.equal(f.counts.suspicious_reports, 2); // 0x04 reported, 0x06 no community data
  assert.equal(f.counts.liquidity, 1);
  assert.equal(f.counts.pool_age, 1);
  assert.equal(f.counts.volume_24h, 1);
  assert.deepEqual(f.dropped.find((d) => d.pool === "0x05")!.reasons, ["volume_24h", "pool_age"]);
  assert.match(f.dropped.find((d) => d.pool === "0x06")!.detail.join(), /community data missing/);
  // A USD stablecoin is dropped before Claude is asked (TRADING_DROP_STABLECOINS=false keeps it).
  const stable = { ...pool("0x30", C, USDC.toLowerCase(), { sus: 0 }), attributes: { ...pool("0x30", C, USDC.toLowerCase(), { sus: 0 }).attributes, base_token_price_usd: "1.0027", price_change_percentage: { h1: "0.2", h24: "0.04" } } };
  const fs = filterPools(parseTrending({ data: [stable], included: trendingJson.included }, NOW), settings({}).filters);
  assert.equal(fs.counts.stablecoin, 1);
  assert.equal(filterPools(parseTrending({ data: [stable], included: trendingJson.included }, NOW), settings({ TRADING_DROP_STABLECOINS: "false" }).filters).passed.length, 1);
  const twin = filterPools(parseTrending({ data: [pool("0x10", C, USDC.toLowerCase(), { sus: 1 }), pool("0x11", C, WETH, { sus: 0 })], included: trendingJson.included }, NOW), settings({}).filters);
  assert.equal(twin.passed.length, 0, "a report on one pool of a token drops its other pools");
  assert.match(twin.dropped[1].detail.join(), /another pool/);
  const held = filterPools(parseTrending(trendingJson, NOW), settings({}).filters, { held: new Set([A]) });
  assert.equal(held.passed.length, 0);
  assert.equal(held.counts.already_held, 2);
});

test("the trending and token-info requests are Seller Probe's CoinGecko request pointed at other paths", () => {
  const item = {
    id: "cg",
    operator: "CoinGecko",
    operator_key: "payto:0x110c",
    host: "pro-api.coingecko.com",
    url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973",
    category: "data",
    price_usd: 0.01,
    reasons: { listed_in: ["known_company"] },
    last: {
      ts: "2026-11-30T16:15:44.760Z",
      date: "2026-11-30",
      category: "C3",
      v1_category: "as_described",
      network: "eip155:8453",
      amount: "5000",
      request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973?include=top_pools&include_composition=true", values: [] },
    },
  };
  const base = coingeckoBase([item], new Map(), NOW)!;
  assert.ok(base);
  const t = trendingTarget(base);
  assert.equal(t.request.url, "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/trending_pools?duration=1h&include=base_token%2Cquote_token%2Cdex&include_gt_community_data=true");
  assert.equal(t.priceUsd, 0.005);
  const i = tokenInfoTarget(base, A.toUpperCase().replace("0X", "0x"));
  assert.equal(i.request.url, `https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/${A}?include=top_pools`);
  assert.ok(i.request.values!.some((v) => v.name === "address" && v.value === A));
  // Without Seller Probe's verdict nothing is built.
  assert.equal(coingeckoBase([{ ...item, last: { ...item.last, v1_category: "not_as_described" } }], new Map(), NOW), null);
  // The token endpoint judged otherwise (2026-12-07: A1, usage not published), search/pools still as described:
  // the purchases rest on search/pools, and the requests are built the same way.
  const pools = { ...item, id: "cg-pools", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools", last: { ...item.last, request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools?query=weth&network=base", values: [] } } };
  const viaPools = coingeckoBase([{ ...item, last: { ...item.last, category: "A1", v1_category: "no_usage" } }, pools], new Map(), NOW)!;
  assert.equal(viaPools.id, "cg-pools");
  assert.equal(trendingTarget(viaPools).request.url, t.request.url);
  // Not another seller's endpoint, and not the bare /onchain root.
  assert.equal(coingeckoBase([{ ...pools, host: "api.example.com", url: "https://api.example.com/api/v3/x402/onchain/search/pools", last: { ...pools.last, request: { method: "GET", url: "https://api.example.com/api/v3/x402/onchain/search/pools", values: [] } } }], new Map(), NOW), null);
  assert.equal(coingeckoBase([{ ...pools, url: "https://pro-api.coingecko.com/api/v3/x402/onchain", last: { ...pools.last, request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain", values: [] } } }], new Map(), NOW), null);
});

/** Uniswap /quote stand-in: buy gives `out` tokens, sell gives `back` USDC. */
const uniFake = (o: { out?: string; back?: string; routing?: string; fee?: { sellFeeBps?: string }; fail?: "buy" | "sell" }) =>
  (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    const isBuy = body.tokenIn === USDC;
    if (o.fail === (isBuy ? "buy" : "sell")) return new Response("no route", { status: 404 });
    const route = [[{ tokenIn: { address: body.tokenIn, ...(isBuy ? {} : o.fee) }, tokenOut: { address: body.tokenOut, ...(isBuy ? o.fee : {}) } }]];
    return new Response(JSON.stringify({ routing: o.routing ?? "CLASSIC", quote: { output: { amount: isBuy ? o.out ?? "10000000000000000000" : o.back ?? "4900000" }, routeString: "v3", route }, permitData: null }), { status: 200 });
  }) as unknown as typeof fetch;

const sellOpts = (f: typeof fetch) => ({ testUsd: 5, maxLossPct: 3, slippagePct: 1, wallet: "0xAE7C34B72D0f49605ee2448C5f0D0eCFB4fcfeC8", uniswapKey: "k", venues: ["uniswap" as const], fetchImpl: f });
const ref = { address: A, symbol: "AAA", name: "AAA", decimals: 18 };

test("sellability: a round trip in quotes; loss, routing, transfer fees and missing routes fail", async () => {
  const ok = await sellability(ref, sellOpts(uniFake({ back: "4900000" })));
  assert.equal(ok.ok, true);
  assert.equal(ok.lossPct, 2);
  const lossy = await sellability(ref, sellOpts(uniFake({ back: "4800000" })));
  assert.equal(lossy.ok, false);
  assert.match(lossy.reason, /loses 4%/);
  const fot = await sellability(ref, sellOpts(uniFake({ back: "4990000", fee: { sellFeeBps: "300" } })));
  assert.equal(fot.ok, false);
  assert.match(fot.reason, /transfer fee/);
  const dutch = await sellability(ref, sellOpts(uniFake({ routing: "DUTCH_V2" })));
  assert.equal(dutch.ok, false);
  const none = await sellability(ref, sellOpts(uniFake({ fail: "sell" })));
  assert.equal(none.ok, false);
  assert.match(none.reason, /no sell quote/);
});

function fakeClaude(parsed: unknown) {
  const calls: any[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (params: any) => {
          calls.push(params);
          return { model: params.model, stop_reason: "end_turn", stop_details: null, usage: { input_tokens: 9000, output_tokens: 800, iterations: [{ type: "message" }] }, content: [{ type: "text", text: JSON.stringify(parsed) }], parsed_output: parsed };
        },
      },
    },
  };
  return { client: client as any, calls };
}

const cand = (): Candidate => {
  const p = parseTrending(trendingJson, NOW)[0];
  return {
    pool: p,
    sell: { token: A, symbol: "AAA", ok: true, testUsd: 5, tokenOut: "1", usdcBack: 4.9, lossPct: 2, routing: { buy: "CLASSIC", sell: "CLASSIC" }, route: { buy: "v3", sell: "v3" }, transferFeeBps: null, reason: "", venue: "uniswap", tried: [] },
    info: { key: "token_info:AAA", record: { request: { method: "GET", url: "https://x/tokens/a" }, amount_usd: 0.005, verdict: "as_described" } as any, json: {}, body: '{"data":{"attributes":{"symbol":"AAA"}}}' },
  };
};
const limits = { buyMaxUsd: 5, heldMaxUsd: 20, heldCostUsd: 0, maxTokens: 3, heldCount: 0, usdcAvailable: 2, takeProfitPct: 20, stopLossPct: 10, maxHoldH: 48 };
const llm = { model: "claude-opus-5-5", effort: "high" as const };

test("pick: Claude gets each value with its id, cites them, and picks one of the candidates, or none", async () => {
  const answer = (prompt: string) => ({ action: "buy", token: A.toUpperCase().replace("0X", "0x"), amount_usd: 2.004, claims: [claimFrom(prompt, "AAA's token info names it, and the round trip loses 2%", "coingecko.token_info.AAA.data.attributes.symbol", "aa.roundtrip.AAA.loss_pct")] });
  const calls: any[] = [];
  const client = { beta: { messages: { parse: async (params: any) => { calls.push(params); const parsed = answer(params.messages[0].content); return { model: params.model, stop_reason: "end_turn", usage: { input_tokens: 9000, output_tokens: 800 }, content: [], parsed_output: parsed }; } } } } as any;
  const d = await pick([cand()], limits, [], { client, ...llm, requireNonPrice: false });
  assert.equal(d.action, "buy");
  assert.equal(d.token, A);
  assert.equal(d.sizeUsd, 2);
  assert.equal(d.citationCheck!.result, "ok");
  assert.equal(calls.length, 1);
  const user = calls[0].messages[0].content as string;
  assert.ok(user.includes('`coingecko.token_info.AAA.data.attributes.symbol` = "AAA"'), "token info, field names kept, with ids");
  assert.ok(user.includes("`aa.limits.usdc_available` = 2"));
  assert.ok(user.includes("`aa.limits.exit_rules.take_profit_pct` = 20"));
  assert.deepEqual(d.citations!.map((c) => [c.id, c.seller, c.paid]), [["coingecko.token_info.AAA.data.attributes.symbol", "CoinGecko", "free"], ["aa.roundtrip.AAA.loss_pct", "AA", "computed"]]);

  const strayClient = { beta: { messages: { parse: async (params: any) => ({ model: params.model, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [], parsed_output: { ...answer(params.messages[0].content), token: B } }) } } } as any;
  const stray = await pick([cand()], limits, [], { client: strayClient, ...llm, requireNonPrice: false });
  assert.equal(stray.action, "none");
  assert.match(stray.reason, /not a candidate/);

  const { calls: none } = fakeClaude({});
  const empty = await pick([], limits, [], { client: fakeClaude({}).client, ...llm });
  assert.equal(empty.action, "none");
  assert.equal(none.length, 0, "no candidates, no call");
});

test("exit rules: take profit, stop loss, expiry, in that order", () => {
  const cfg = { takeProfitPct: 20, stopLossPct: 10, maxHoldMs: 48 * 3_600_000, stockTakeProfitPct: 5, stockStopLossPct: 3, stockMaxHoldDays: 5 };
  const p = { openedAt: "2026-12-06T00:00:00Z" };
  const t = Date.parse("2026-12-06T12:00:00Z");
  assert.equal(exitRule(p, 20, cfg, t), "take_profit");
  assert.equal(exitRule(p, -10, cfg, t), "stop_loss");
  assert.equal(exitRule(p, 5, cfg, t), null);
  assert.equal(exitRule(p, null, cfg, t), null);
  assert.equal(exitRule(p, 5, cfg, Date.parse("2026-12-08T00:00:00Z")), "expiry");
});

test("exit rules for tokenized stocks: +5% / −3% / 5 US trading days; only the stop loss while the market is closed", () => {
  const cfg = { takeProfitPct: 20, stopLossPct: 10, maxHoldMs: 48 * 3_600_000, stockTakeProfitPct: 5, stockStopLossPct: 3, stockMaxHoldDays: 5 };
  const p = { openedAt: "2026-12-07T15:00:00Z", stock: true }; // Monday 10:00 ET
  const open = { open: true };
  const closed = { open: false };
  const monLater = Date.parse("2026-12-07T18:00:00Z");
  assert.equal(exitRule(p, 5, cfg, monLater, open), "take_profit");
  assert.equal(exitRule(p, 4.9, cfg, monLater, open), null, "the token rules (+20%) do not apply");
  assert.equal(exitRule(p, -3, cfg, monLater, open), "stop_loss");
  assert.equal(exitRule(p, 12, cfg, monLater, closed), null, "no take profit while closed");
  assert.equal(exitRule(p, -3.5, cfg, monLater, closed), "stop_loss", "the stop loss applies while closed");
  // Five trading days after Monday 12-07 is Monday 12-14; Saturday 12-12 is only four.
  assert.equal(exitRule(p, 0, cfg, Date.parse("2026-12-12T16:00:00Z"), closed), null);
  assert.equal(exitRule(p, 0, cfg, Date.parse("2026-12-11T16:00:00Z"), open), null);
  assert.equal(exitRule(p, 0, cfg, Date.parse("2026-12-14T15:00:00Z"), open), "expiry");
  assert.equal(exitRule(p, 0, cfg, Date.parse("2026-12-14T15:00:00Z"), closed), null, "expiry waits for the open");
});

test("US market hours: weekdays 9:30–16:00 New York time, holidays and early closes, daylight saving", () => {
  assert.equal(usMarket(Date.parse("2026-12-07T14:29:00Z"), {}).open, false);
  assert.equal(usMarket(Date.parse("2026-12-07T14:30:00Z"), {}).open, true);
  assert.equal(usMarket(Date.parse("2026-12-07T21:00:00Z"), {}).open, false);
  assert.equal(usMarket(Date.parse("2026-12-05T16:00:00Z"), {}).reason, "weekend");
  assert.equal(usMarket(Date.parse("2026-12-25T16:00:00Z"), {}).reason, "US market holiday");
  assert.equal(usMarket(Date.parse("2026-12-24T18:30:00Z"), {}).open, false, "13:00 early close");
  assert.equal(usMarket(Date.parse("2027-03-15T13:30:00Z"), {}).open, true, "EDT: 9:30 is 13:30 UTC");
  assert.equal(usMarket(Date.parse("2026-12-08T16:00:00Z"), { TRADING_MARKET_HOLIDAYS: "2026-12-08" }).open, false);
  assert.equal(isTokenizedStock({ address: "0xb2000000000000000000002d0ba3164cc74f58b7" }), true);
  assert.equal(isTokenizedStock({ address: A, coingeckoId: "micron-coinbase-tokenized-stock" }), true);
  assert.equal(isTokenizedStock({ address: A, coingeckoId: "doppler-finance" }), false);
  // A tokenized stock in the trending list is dropped while the market is closed.
  const fc = filterPools(parseTrending(trendingJson, NOW), settings({}).filters, { marketOpen: false, isStock: (t) => t.address === A });
  assert.equal(fc.counts.market_closed, 2);
  assert.equal(fc.passed.length, 0);
});

test("exit review: a paper position at +25% is sold from the quote and leaves the book", async () => {
  state.resetMemoryState();
  const pos: Position = { token: A, symbol: "AAA", decimals: 18, pool: "0x01", dryRun: true, amount: "10000000000000000000", costUsd: 4, gasUsd: 0.01, openedAt: "2026-12-06T11:00:00Z", runId: "r", last: null };
  await state.hashSet("trading:positions:paper", A, pos);
  const keep: Position = { ...pos, token: B, symbol: "BBB" };
  await state.hashSet("trading:positions:paper", B, keep);
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (String(url).includes("/quote")) {
      const value = body.tokenIn === A ? "5000000" : "4100000"; // AAA +25%, BBB +2.5%
      return new Response(JSON.stringify({ routing: "CLASSIC", quote: { output: { amount: value }, gasFeeUSD: "0.003" }, permitData: null }));
    }
    if (String(url).includes("/check_approval")) return new Response(JSON.stringify({ approval: null, cancel: null }));
    if (String(url).includes("/swap")) return new Response(JSON.stringify({ swap: { to: "0x" + "1".repeat(40), data: "0xdeadbeef", value: "0" } }));
    if (body.method === "eth_call") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" + (10n ** 21n).toString(16) }));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const out = await exitReview(Date.parse("2026-12-06T12:00:00Z"));
    assert.equal(out.length, 1);
    assert.equal(out[0].reason, "take_profit");
    assert.equal(out[0].proceedsUsd, 5);
    assert.equal(out[0].realizedUsd, 1);
    assert.equal(out[0].gasUsd, 0.003);
    const left = await positions(true);
    assert.deepEqual(left.map((p) => p.symbol), ["BBB"]);
    assert.equal(left[0].last!.pnlPct, 2.5);
  } finally {
    globalThis.fetch = real;
  }
});

test("token ledger: realized from exits, unrealized from the last quotes, costs per cycle", () => {
  const sel = (o: { dryRun: boolean; data: number; usage?: [number, number]; bought?: boolean; gas?: number }) =>
    ({ kind: "select", dryRun: o.dryRun, research: { spentUsd: o.data, pendingUsd: 0 }, decision: { llm: o.usage ? { modelRequested: "claude-opus-5-5", modelServed: "claude-opus-5-5", usage: { inputTokens: o.usage[0], outputTokens: o.usage[1] } } : null }, position: o.bought ? {} : null, swap: o.bought ? {} : null, gasUsd: o.gas ?? null }) as any;
  const l = buildTokenLedger(
    [sel({ dryRun: false, data: 0.02, usage: [10_000, 1_000], bought: true, gas: 0.01 }), sel({ dryRun: false, data: 0.005 }), sel({ dryRun: true, data: 0.02, usage: [10_000, 1_000], bought: true, gas: 0.003 })],
    [{ dryRun: false, reason: "take_profit", realizedUsd: 1, gasUsd: 0.01 } as any, { dryRun: false, reason: "manual", realizedUsd: null, gasUsd: 0.002 } as any],
    [{ dryRun: false, costUsd: 4, last: { valueUsd: 3.5 } } as any, { dryRun: true, costUsd: 5, last: { valueUsd: null } } as any]
  );
  const claude = (10_000 * 4 + 1_000 * 20) / 1e6;
  assert.equal(l.live.cycles, 2);
  assert.equal(l.live.buys, 1);
  assert.equal(l.live.sells, 1);
  assert.deepEqual(l.live.exits, { take_profit: 1 });
  assert.equal(l.live.dataUsd, 0.025);
  assert.equal(l.live.gasUsd, 0.022);
  assert.equal(l.live.unrealizedUsd, -0.5);
  assert.ok(Math.abs(l.live.netUsd! - (1 - 0.5 - 0.025 - 0.022 - claude)) < 1e-9);
  assert.equal(l.paper.unrealizedUsd, null, "a position without a quote leaves unrealized unknown");
  assert.equal(l.paper.netUsd, null);
});

test("TRADING_WATCH is off unless set to true; the select runs unless TRADING_SELECT=false", () => {
  assert.equal(settings({}).watch, false);
  assert.equal(settings({ TRADING_WATCH: "true" }).watch, true);
  assert.equal(settings({}).select, true);
  assert.equal(settings({ TRADING_SELECT: "false" }).select, false);
  const s = settings({});
  assert.equal(s.buyMaxUsd, 50);
  assert.equal(s.heldMaxUsd, 100);
  assert.equal(s.maxTokens, 4);
  assert.equal(s.reserveEth, 0.0003);
  assert.equal(s.selectEveryMs, 3 * 3_600_000);
  assert.equal(s.llmEffort, "medium");
  assert.equal(s.exitEveryMs, 300_000);
});

import { selectCycle, setSelectDepsForTest } from "../trading/select";
import { setTradingDepsForTest } from "../trading/agent";

test("select cycle (dry run): trending → filters → sellability → token info → Claude → caps → quote; a paper position", async () => {
  state.resetMemoryState();
  process.env.TRADING_STOCK_TOKENS = "none";
  process.env.ANTHROPIC_API_KEY = "test";
  delete process.env.TRADING_DRY_RUN;
  const cgItem = {
    id: "cg", operator: "CoinGecko", operator_key: "payto:0x110c", host: "pro-api.coingecko.com",
    url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973",
    category: "data", price_usd: 0.01, reasons: { listed_in: ["known_company"] },
    last: { ts: new Date(Date.now() - 86_400_000).toISOString(), date: "x", category: "C3", v1_category: "as_described", network: "eip155:8453", amount: "5000", request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973?include=top_pools", values: [] } },
  };
  setTradingDepsForTest({ loadSources: async () => ({ items: [cgItem], generatedAt: null, catalog: new Map() }) as any, usdcBalance: async () => 15 });
  const fresh = { ...trendingJson, data: trendingJson.data.map((p) => ({ ...p, attributes: { ...p.attributes, pool_created_at: p.attributes.pool_created_at === "2026-12-06T00:00:00Z" ? new Date().toISOString() : p.attributes.pool_created_at } })) };
  const asked: string[] = [];
  setSelectDepsForTest({
    x402Client: () => ({}) as any,
    research: async (list) => {
      const bought = list.map(({ key, target }) => {
        asked.push(target.request.url);
        const json = key === "trending" ? fresh : { data: { attributes: { symbol: "AAA" } } };
        return { key, json, body: JSON.stringify(json), record: { host: target.host, request: target.request, verdict: "as_described", verdict_reason: "ok", quoted_usd: 0.005, amount_usd: 0.005, tx: "0xpaid", network: "eip155:8453", checks: [] } as any };
      });
      return { bought, spentUsd: 0.005 * list.length, pendingUsd: 0, skipped: [] };
    },
  });
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (String(url).includes("/quote")) {
      const buy = body.tokenIn === USDC;
      return new Response(JSON.stringify({ routing: "CLASSIC", quote: { output: { amount: buy ? String(BigInt(body.amount) * 10n ** 12n * 2n) : String(BigInt(body.amount) / (10n ** 12n * 2n) * 99n / 100n) }, gasFeeUSD: "0.004", routeString: "v3" }, permitData: null }));
    }
    if (String(url).includes("/check_approval")) return new Response(JSON.stringify({ approval: null, cancel: null }));
    if (String(url).includes("/swap")) return new Response(JSON.stringify({ swap: { to: "0x" + "1".repeat(40), data: "0xdeadbeef", value: "0" } }));
    if (body.method === "eth_call") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" + (10n ** 9n).toString(16) }));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const { client, calls } = (() => {
      const calls: any[] = [];
      return { calls, client: { beta: { messages: { parse: async (p: any) => { calls.push(p); const parsed = { action: "buy", token: A, amount_usd: 3, claims: [claimFrom(p.messages[0].content, "it can be sold back", (p.messages[0].content.match(/`(aa\.roundtrip\.[^`]+\.loss_pct)`/) ?? [])[1] ?? "aa.roundtrip.missing")] }; return { model: p.model, stop_reason: "end_turn", stop_details: null, usage: { input_tokens: 5000, output_tokens: 500, iterations: [] }, content: [{ type: "text", text: JSON.stringify(parsed) }], parsed_output: parsed }; } } } } };
    })();
    setSelectDepsForTest({ claude: () => client as any });
    const r = (await selectCycle({}))!;
    assert.equal(r.dryRun, true);
    assert.equal(r.trending!.length, 6);
    assert.equal(r.filters!.passed, 1);
    assert.equal(r.room!.maxBuyNowUsd, 4.7, "per buy $50, room $100, USDC 15 − reserve 10 − this cycle's data budget 0.30");
    assert.equal(r.sellability[0].testUsd, 4.7, "candidates quoted at the most this cycle could buy");
    assert.equal(r.sellability[0].lossPct, 1);
    assert.equal(r.sellability.length, 2, "quoted again at the $3 Claude chose");
    assert.equal(r.sellability[1].testUsd, 3);
    assert.equal(r.plan!.quotedUsd, 3);
    assert.match(calls[0].messages[0].content, /`aa\.limits\.max_buy_now_usd` = 4\.7\n/);
    assert.match(calls[0].messages[0].content, /`aa\.limits\.held_total_covers` = "Base and Solana together"/);
    assert.deepEqual(r.candidates.map((c) => c.symbol), ["AAA"]);
    assert.ok(asked[0].includes("/trending_pools?"));
    assert.ok(asked[1].includes(`/tokens/${A}?include=top_pools`));
    assert.equal(calls.length, 1);
    assert.equal(r.decision.action, "buy");
    assert.equal(r.plan!.refused, null);
    assert.equal(r.swap!.error, undefined);
    assert.ok(r.swap!.calldata, "/swap built, not sent");
    assert.equal(r.research.spentUsd, 0.01);
    assert.equal(r.position!.costUsd, 3);
    assert.equal(r.gasUsd, 0.004);
    assert.deepEqual((await positions(true)).map((p) => p.symbol), ["AAA"]);

    // Next hour: AAA is held, so nothing passes; over-cap proposals are refused, not cut down.
    const again = (await selectCycle({}))!;
    assert.equal(again.filters!.counts.already_held, 2);
    assert.equal(again.position, null);

    state.resetMemoryState();
    setSelectDepsForTest({ claude: () => ({ beta: { messages: { parse: async (p: any) => { const parsed = { action: "buy", token: A, amount_usd: 60, claims: [claimFrom(p.messages[0].content, "it can be sold back", (p.messages[0].content.match(/`(aa\.roundtrip\.[^`]+\.loss_pct)`/) ?? [])[1] ?? "aa.roundtrip.missing")] }; return { model: p.model, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [], parsed_output: parsed }; } } } }) as any });
    const over = (await selectCycle({}))!;
    assert.equal(over.plan!.usd, 60);
    assert.match(over.plan!.refused!, /per-buy cap \$50/);
    assert.equal(over.swap, null);
    assert.equal((await positions(true)).length, 0);
  } finally {
    globalThis.fetch = real;
    delete process.env.ANTHROPIC_API_KEY;
  }
});


import { parseStocks, filterStocks, stocksTarget, STOCK_TOKENS } from "../trading/stocks";
import { usMarket, isTokenizedStock } from "../trading/market";
import { setKyberPacingForTest } from "../trading/kyber";
setKyberPacingForTest(0);
import { exitReview as exitReview2 } from "../trading/select";

/** KyberSwap stand-in: routes give `rate` token units per USDC unit (and back), build returns calldata. */
const kyberFake = (rate: bigint, seen: string[]) => async (url: string, init: any) => {
  seen.push(String(url));
  if (String(url).includes("/routes?")) {
    const q = new URL(String(url)).searchParams;
    const amt = BigInt(q.get("amountIn")!);
    const out = q.get("tokenIn")!.toLowerCase() === USDC.toLowerCase() ? amt * rate : (amt / rate) * 999n / 1000n;
    return new Response(JSON.stringify({ code: 0, message: "ok", data: { routeSummary: { amountIn: String(amt), amountOut: String(out), gasUsd: "0.002", route: [[{ exchange: "aero-cl" }]] }, routerAddress: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5" } }));
  }
  if (String(url).includes("/route/build")) {
    const b = JSON.parse(init.body);
    return new Response(JSON.stringify({ code: 0, message: "ok", data: { amountIn: b.routeSummary.amountIn, amountOut: b.routeSummary.amountOut, gasUsd: "0.003", data: "0xe21fd0e9", routerAddress: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", transactionValue: "0" } }));
  }
  return null;
};

test("sellability: when Uniswap has no route, the round trip is tried on KyberSwap", async () => {
  const seen: string[] = [];
  const k = kyberFake(100n, seen);
  const f = (async (url: string, init: any) => (await k(url, init)) ?? new Response("no route", { status: 404 })) as unknown as typeof fetch;
  const s = await sellability(ref, { ...sellOpts(f), venues: undefined });
  assert.equal(s.ok, true);
  assert.equal(s.venue, "kyber");
  assert.equal(s.tried[0].venue, "uniswap");
  assert.match(s.tried[0].reason, /no buy quote/);
  assert.equal(s.lossPct, 0.1);
  assert.equal(s.route.buy, "aero-cl");
});

test("stocks: one token_price call for all of them, parsed per token, liquidity and volume floors", () => {
  const base = coingeckoBase([{ id: "cg", operator: "CoinGecko", operator_key: "k", host: "pro-api.coingecko.com", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0x1", category: "data", reasons: { listed_in: ["known_company"] }, last: { ts: NOW.toISOString(), date: "x", category: "C3", v1_category: "as_described", network: "eip155:8453", amount: "5000", request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0x0000000000000000000000000000000000000001", values: [] } } }], new Map(), NOW)!;
  const t = stocksTarget(base, STOCK_TOKENS.slice(0, 2).map((x) => x.address));
  assert.equal(t.request.url, `https://pro-api.coingecko.com/api/v3/x402/onchain/simple/networks/base/token_price/${STOCK_TOKENS[0].address},${STOCK_TOKENS[1].address}?include_market_cap=true&include_24hr_vol=true&include_24hr_price_change=true&include_total_reserve_in_usd=true`);
  assert.equal(STOCK_TOKENS.length, 11, "the 10 of base.org/stocks and ANTc");
  const [m, t2] = STOCK_TOKENS;
  const json = { data: { attributes: { token_prices: { [m.address.toUpperCase().replace("0X", "0x")]: "450.1" }, market_cap_usd: { [m.address]: "1300000" }, h24_volume_usd: { [m.address]: "3900000", [t2.address]: "20000" }, h24_price_change_percentage: { [m.address]: "-0.5" }, total_reserve_in_usd: { [m.address]: "297000", [t2.address]: "500000" } } } };
  const reads = parseStocks(json, STOCK_TOKENS.slice(0, 2));
  assert.equal(reads[0].priceUsd, 450.1);
  assert.equal(reads[0].reserveUsd, 297000);
  assert.equal(reads[1].priceUsd, null);
  const f = filterStocks(reads, settings({}).filters, { held: new Set() });
  assert.deepEqual(f.passed.map((x) => x.symbol), ["MSFTc"]);
  assert.deepEqual(f.dropped[0].reasons, ["volume_24h"]);
});

test("select cycle (dry run): a tokenized stock Uniswap cannot route is checked, bought and exited through KyberSwap", async () => {
  state.resetMemoryState();
  process.env.ANTHROPIC_API_KEY = "test";
  delete process.env.TRADING_DRY_RUN;
  const [m] = STOCK_TOKENS;
  process.env.TRADING_STOCK_TOKENS = m.address;
  const cgItem = {
    id: "cg", operator: "CoinGecko", operator_key: "payto:0x110c", host: "pro-api.coingecko.com",
    url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973",
    category: "data", price_usd: 0.01, reasons: { listed_in: ["known_company"] },
    last: { ts: new Date(Date.now() - 86_400_000).toISOString(), date: "x", category: "C3", v1_category: "as_described", network: "eip155:8453", amount: "5000", request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973?include=top_pools", values: [] } },
  };
  setTradingDepsForTest({ loadSources: async () => ({ items: [cgItem], generatedAt: null, catalog: new Map() }) as any, usdcBalance: async () => 15 });
  const stocksJson = { data: { attributes: { token_prices: { [m.address]: "450" }, h24_volume_usd: { [m.address]: "3900000" }, total_reserve_in_usd: { [m.address]: "300000" } } } };
  setSelectDepsForTest({
    x402Client: () => ({}) as any,
    research: async (list) => ({
      bought: list.map(({ key, target }) => {
        const json = key === "stocks" ? stocksJson : { data: [], included: [] };
        return { key, json, body: JSON.stringify(json), record: { host: target.host, request: target.request, verdict: "as_described", verdict_reason: "ok", quoted_usd: 0.005, amount_usd: 0.005, tx: "0xpaid", network: "eip155:8453", checks: [] } as any };
      }),
      spentUsd: 0.005 * list.length,
      pendingUsd: 0,
      skipped: [],
    }),
  });
  const seen: string[] = [];
  const k = kyberFake(10n ** 2n, seen); // 1 USDC unit (1e-6) → 100 units (1e-6 of a 8-decimal token)
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const kk = await k(url, init);
    if (kk) return kk;
    const body = init?.body ? JSON.parse(init.body) : {};
    if (String(url).includes("trade-api.gateway.uniswap.org")) return new Response("no route", { status: 404 });
    if (body.method === "eth_call") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" + (10n ** 12n).toString(16) }));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  let prompt = "";
  setSelectDepsForTest({ market: () => ({ open: true, reason: "US market open (test)", nyDate: "2026-12-07" }) });
  setSelectDepsForTest({ claude: () => ({ beta: { messages: { parse: async (p: any) => { prompt = p.messages[0].content; const parsed = { action: "buy", token: m.address, amount_usd: 2, claims: [claimFrom(p.messages[0].content, "it can be sold back", (p.messages[0].content.match(/`(aa\.roundtrip\.[^`]+\.loss_pct)`/) ?? [])[1] ?? "aa.roundtrip.missing")] }; return { model: p.model, stop_reason: "end_turn", usage: { input_tokens: 3000, output_tokens: 300 }, content: [], parsed_output: parsed }; } } } }) as any });
  try {
    const r = (await selectCycle({}))!;
    assert.equal(r.stocks!.passed, 1);
    assert.deepEqual(r.candidates.map((c) => [c.symbol, c.source, c.venue]), [["MSFTc", "stocks", "kyber"]]);
    assert.ok(prompt.includes("`coingecko.token_price.MSFTc.token_prices` = \"450\"") && prompt.includes("`coingecko.token_price.MSFTc.h24_volume_usd` = \"3900000\""), "the stock data is given per field, with its id");
    assert.ok(prompt.includes("tokenized stock"));
    assert.equal(r.swap!.venue, "kyber");
    assert.equal(r.swap!.error, undefined);
    assert.equal(r.swap!.calldata!.to, "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
    assert.equal(r.position!.venue, "kyber");
    assert.equal(r.position!.source, "stocks");
    assert.equal(r.position!.amount, String(2_000_000n * 100n));
    // The exit review quotes it on KyberSwap.
    const before = seen.length;
    await exitReview2(Date.now());
    assert.ok(seen.slice(before).some((u) => u.includes("/routes?") && u.includes(`tokenIn=${m.address}`)));
    assert.equal((await positions(true))[0].last!.valueUsd, 1.998);
    assert.equal(r.position!.stock, true);

    // With the market closed, the stocks are not considered: no stock data is bought.
    state.resetMemoryState();
    setSelectDepsForTest({ market: () => ({ open: false, reason: "weekend", nyDate: "2026-12-12" }) });
    const shut = (await selectCycle({}))!;
    assert.equal(shut.stocks, undefined);
    assert.ok(!shut.research.bought.some((b) => b.key === "stocks"));
    assert.ok(shut.notes.some((n) => /stocks not considered: weekend/.test(n)));
  } finally {
    setSelectDepsForTest({ market: (ms: number) => usMarket(ms) });
    globalThis.fetch = real;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.TRADING_STOCK_TOKENS;
  }
});
