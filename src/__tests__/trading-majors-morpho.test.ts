/** 2026-12-23: major tokens as candidates (same filters and round trip as trending), idle USDC in Morpho, and the public decision log. */
process.env.TRADING_NANSEN = "false";
process.env.TRADING_TRENDING = "false"; // the trending path has its own tests; here the major tokens alone
process.env.TRADING_CITE_NONPRICE = "false"; // Nansen is off here, so no value but a price could be cited
import { test } from "node:test";
import assert from "node:assert/strict";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
process.env.CIRCLE_EVM_WALLET_ID = "w-1";
process.env.CIRCLE_EVM_WALLET_ADDRESS = "0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8";
process.env.CIRCLE_API_KEY = "test";
process.env.CIRCLE_ENTITY_SECRET = "00".repeat(32);

import { selectCycle, setSelectDepsForTest } from "../trading/select";
import { setTradingDepsForTest } from "../trading/agent";
import { MAJOR_TOKENS, USDC, WETH } from "../trading/config";
import { checkPrepared, morphoConfig, morphoMove, morphoPlan, setMorphoDepsForTest, MORPHO_RUNS_KEY, type Prepared, type MorphoRun } from "../trading/morpho";
import { buildLog, dayPage, jsonFeed, rssFeed } from "../store/decision-log";
import type { ChainOps } from "../trading/chains";
import * as state from "../trading/state";
import { claimFrom } from "./cite-helper";
import { pickSystemPrompt, BASE_PICK } from "../trading/pick";

const ME = "0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8";
const CBBTC = MAJOR_TOKENS.base.find((t) => t.symbol === "cbBTC")!.address;
const MORPHO_T = MAJOR_TOKENS.base.find((t) => t.symbol === "MORPHO")!.address;
const usdcL = USDC.toLowerCase();

/** CoinGecko token info for a major token: its pool against USDC. */
const info = (token: string, sym: string, o: { created?: string; price?: string; h24?: string } = {}) => ({
  data: { id: `base_${token}`, type: "token", attributes: { address: token, symbol: sym, name: sym, decimals: 18, price_usd: o.price ?? "100" } },
  included: [
    {
      id: `base_pool${sym}`,
      type: "pool",
      attributes: { address: `0xpool${sym}`, name: `${sym} / USDC`, pool_created_at: o.created ?? "2025-01-01T00:00:00Z", reserve_in_usd: "5000000", volume_usd: { h24: "9000000" }, base_token_price_usd: o.price ?? "100", price_change_percentage: { h1: "0.4", h24: o.h24 ?? "2.1" } },
      relationships: { base_token: { data: { id: `base_${token}`, type: "token" } }, quote_token: { data: { id: `base_${usdcL}`, type: "token" } }, dex: { data: { id: "uniswap-v3-base", type: "dex" } } },
    },
  ],
});

function chainStub(o: { calls: string[]; sellFails?: Set<string>; usdc?: number }): ChainOps {
  const c: any = {
    id: "base",
    network: "base",
    label: "Base",
    usdc: USDC,
    quotes: new Set([usdcL, WETH.toLowerCase()]),
    norm: (a: string) => a.toLowerCase(),
    prefix: "trading",
    explorerTx: (tx: string) => tx,
    reserveUsdc: 10,
    reserveNative: null,
    wallet: () => ({ id: "w-1", address: ME }),
    usdcBalance: async () => o.usdc ?? 100,
    nativeBalance: async () => null,
    tokenBalance: async () => null,
    x402Client: () => ({}),
    dataTarget: (t: any) => t,
    sellability: async (t: any, usd: number) => {
      o.calls.push(`sell:${t.symbol}:${usd}`);
      const bad = o.sellFails?.has(t.address);
      return { token: t.address, symbol: t.symbol, ok: !bad, venue: "uniswap", testUsd: usd, tokenOut: "1", usdcBack: usd * (bad ? 0.9 : 0.998), lossPct: bad ? 10 : 0.2, routing: { buy: "x", sell: "x" }, route: { buy: "v3", sell: "v3" }, transferFeeBps: null, reason: bad ? "round trip loses 10% (max 1.5%)" : "ok", tried: [] };
    },
    quoteBack: async () => ({ valueUsd: null, venue: null, error: null }),
    swap: async (plan: any) => {
      o.calls.push(`swap:${plan.side}:${plan.usd}`);
      return { side: "buy", tokenIn: USDC, tokenOut: plan.tokenOut, amountIn: String(plan.amountIn), usd: plan.usd, dryRun: false, venue: "uniswap", approval: { needed: false, sent: false }, quote: { amountOut: "1000" }, receipt: { ok: true, amountIn: String(plan.amountIn), amountOut: "1000" }, circle: { txHash: "0xbuy" } };
    },
    gasUsd: async () => 0.001,
    isStock: () => false,
    stocksAllowed: true,
    stocks: async () => ({ tokens: [], note: null }),
    venues: ["uniswap"],
  };
  return c as ChainOps;
}

function setup(o: { calls: string[]; open: boolean; sellFails?: Set<string>; claude: (q: string) => Record<string, unknown> }) {
  state.resetMemoryState();
  process.env.ANTHROPIC_API_KEY = "test";
  setTradingDepsForTest({ loadSources: async () => ({ items: [], generatedAt: null, catalog: new Map() }) as any });
  const bought: string[] = [];
  const prompts: string[] = [];
  const caps: Record<string, string> = { [WETH.toLowerCase()]: "420000000", [CBBTC]: "5100000000", [MORPHO_T]: "1100000000" };
  setSelectDepsForTest({
    chain: () => chainStub(o),
    x402Client: () => ({}) as any,
    market: () => ({ open: o.open, reason: o.open ? "US market open" : "weekend", nyDate: "2026-12-26" }),
    research: async (list) => ({
      bought: list.map(({ key, target }) => {
        bought.push(key);
        const json =
          key === "major_prices"
            ? { data: { attributes: { token_prices: {}, market_cap_usd: caps, h24_volume_usd: {}, h24_price_change_percentage: {}, total_reserve_in_usd: {} } } }
            : key === "token_info:cbBTC"
              ? info(CBBTC, "cbBTC", { price: "95000" })
              : key === "token_info:MORPHO"
                ? info(MORPHO_T, "MORPHO", { created: new Date(Date.now() - 2 * 3_600_000).toISOString(), price: "1.001", h24: "0.2" })
                : key === "token_info:WETH"
                  ? info(WETH.toLowerCase(), "WETH", { price: "3400" })
                  : { data: [] };
        return { key, json, body: JSON.stringify(json), record: { host: target.host, request: target.request, verdict: "as_described", verdict_reason: "ok", quoted_usd: 0.005, amount_usd: 0.005, tx: `0x${"ab".repeat(32)}`, network: "eip155:8453", http_status: 200, checks: [] } as any };
      }),
      spentUsd: 0.005 * list.length,
      pendingUsd: 0,
      skipped: [],
    }),
    claude: () =>
      ({
        beta: {
          messages: {
            parse: async (p: any) => {
              prompts.push(p.messages[0].content);
              const parsed = o.claude(p.messages[0].content);
              return { model: p.model, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 }, content: [], parsed_output: parsed };
            },
          },
        },
      }) as any,
    morphoAssets: async () => null,
    morphoAfterSelect: async () => null,
  });
  return { bought, prompts };
}

test("major tokens: ranked by CoinGecko's market cap, the top 3 through the same filters (pool age, stablecoin) and the round trip, around the clock", async () => {
  const calls: string[] = [];
  const { bought, prompts } = setup({
    calls,
    open: false,
    sellFails: new Set([WETH.toLowerCase()]),
    claude: (q) => ({ action: "none", token: "", amount_usd: 0, claims: [claimFrom(q, "cbBTC can be sold back", "aa.roundtrip.cbBTC.loss_pct")] }),
  });
  try {
    const r = (await selectCycle({}))!;
    assert.equal(r.market!.open, false);
    assert.ok(!r.notes.some((n) => /no data bought this cycle/.test(n)), "the market being closed stops only the stocks");
    assert.deepEqual(r.majors!.ranked.map((x) => x.symbol), ["cbBTC", "MORPHO", "WETH", "VIRTUAL", "AERO"], "by market cap; no cap last");
    const res = Object.fromEntries(r.majors!.results.map((x) => [x.symbol, x.result]));
    assert.equal(res.cbBTC, "candidate");
    assert.match(res.MORPHO, /filtered out: .*USD stablecoin.*pool age 2\.0h < 24h/);
    assert.match(res.WETH, /^round trip: round trip loses 10%/, "WETH may be a major token, and the round trip still applies");
    assert.equal(res.VIRTUAL, "below the top 3 by market cap");
    assert.deepEqual(r.candidates.map((c) => [c.symbol, c.source]), [["cbBTC", "major"]]);
    assert.deepEqual(bought, ["major_prices", "token_info:cbBTC", "token_info:MORPHO", "token_info:WETH"]);
    assert.ok(calls.includes("sell:cbBTC:50"), "quoted at the most this cycle could buy");
    assert.match(prompts[0], /cbBTC — token 0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf \(major token, CoinGecko market cap rank 1 of the major tokens/);
    assert.match(prompts[0], /`coingecko\.token_price\.cbBTC\.market_cap_usd` = "5100000000"/);
    assert.match(prompts[0], /`coingecko\.pool\.cbBTC\.attributes\.reserve_in_usd` = "5000000"/);
    assert.match(pickSystemPrompt(BASE_PICK), /major tokens on Base, ranked by CoinGecko's market cap/);
    assert.equal(r.decision.action, "none");
    assert.equal(r.funnel!.claude, true);
    assert.equal(r.funnel!.majorsRanked, 5);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

/* ── Morpho ─────────────────────────────────────────────────────────────── */

const cfg = morphoConfig()!;
const VAULT = cfg.vault.address.toLowerCase();
const approve = (to: string, spender: string, units: bigint) => ({ to, data: "0x095ea7b3" + spender.toLowerCase().replace(/^0x/, "").padStart(64, "0") + units.toString(16).padStart(64, "0"), value: "0", chainId: "8453", description: "Approve" });
const goodDeposit = (units = 5_000_000n): Prepared => ({
  operation: "deposit",
  summary: "Deposit 5 USDC into vault",
  transactions: [approve(USDC, cfg.contracts.generalAdapter1, units), { to: cfg.contracts.bundler3, data: "0x374f435d00", value: "0", chainId: "8453", description: "Deposit 5 USDC into vault" }],
  simulation: { transfers: [{ token: { address: USDC }, from: ME, to: cfg.contracts.generalAdapter1, amount: { value: "5" } }, { token: { address: cfg.vault.address }, from: "0x0000000000000000000000000000000000000000", to: ME, amount: { value: "4.7" } }] },
  warnings: [],
});

test("Morpho: a prepared deposit is sent only when the simulation passed and every transaction goes to USDC, the vault or Morpho's Bundler3", () => {
  const o = { op: "deposit" as const, user: ME, amountUnits: 5_000_000n, cfg };
  assert.equal(checkPrepared(goodDeposit(), o), null);
  assert.match(checkPrepared({ ...goodDeposit(), warnings: [{ level: "error", code: "SIMULATION_REVERTED", message: "Simulation reverted: ERC20: transfer amount exceeds balance\nmore" }] }, o)!, /^simulation failed: SIMULATION_REVERTED — Simulation reverted: ERC20: transfer amount exceeds balance$/);
  assert.equal(checkPrepared({ ...goodDeposit(), simulation: undefined }, o), "the answer has no simulation");
  const elsewhere = goodDeposit();
  elsewhere.transactions![1] = { ...elsewhere.transactions![1], to: "0x" + "9".repeat(40) };
  assert.match(checkPrepared(elsewhere, o)!, /not the vault or Morpho's Bundler3/);
  const spender = goodDeposit();
  spender.transactions![0] = approve(USDC, "0x" + "8".repeat(40), 5_000_000n);
  assert.match(checkPrepared(spender, o)!, /not Morpho's GeneralAdapter1/);
  assert.match(checkPrepared(goodDeposit(6_000_000n), o)!, /more than the 5000000 to deposit/);
  const noShares = goodDeposit();
  noShares.simulation!.transfers = noShares.simulation!.transfers!.slice(0, 1);
  assert.equal(checkPrepared(noShares, o), "the simulation shows no vault shares reaching the wallet");
  const eth = goodDeposit();
  eth.transactions![1] = { ...eth.transactions![1], value: "1" };
  assert.equal(checkPrepared(eth, o), "a transaction sends ETH");
  const w: Prepared = { transactions: [{ to: cfg.vault.address, data: "0xb460af94", value: "0", chainId: "8453" }], simulation: { transfers: [{ token: { address: USDC }, from: cfg.vault.address, to: ME, amount: { value: "4.99" } }] }, warnings: [] };
  assert.match(checkPrepared(w, { ...o, op: "withdraw" })!, /less than asked/);
  w.simulation!.transfers![0].amount = { value: "5" };
  assert.equal(checkPrepared(w, { ...o, op: "withdraw" }), null);
});

function morphoWorld(o: { prepared: Prepared | { error: string } }) {
  state.resetMemoryState();
  const sent: string[] = [];
  let shares = 0n;
  setMorphoDepsForTest({
    cli: async (args) => ("error" in o.prepared ? { code: 1, stdout: "", stderr: JSON.stringify({ error: "INVALID_INPUT", message: o.prepared.error }) } : { code: 0, stdout: JSON.stringify(o.prepared), stderr: args.join(" ") }),
    mcp: async () => ({ data: [{ address: cfg.vault.address, net_apy: 0.0434, total_assets_usd: 297e6 }] }),
    positionUnits: async () => shares,
    usdcUnits: async () => 50_000_000n,
    send: async (_c, _w, tx) => {
      sent.push(tx.to.toLowerCase());
      if (tx.to.toLowerCase() === cfg.contracts.bundler3.toLowerCase()) shares = 5_000_100n; // the vault's value after the deposit (+ a little interest)
      return { circleId: `c${sent.length}`, state: "CONFIRMED", hash: `0x${String(sent.length).repeat(64)}`, error: null };
    },
    receipt: async (_u, hash) => ({ ok: true, block: 1, gasWei: 10n ** 12n, received: {}, sent: hash.startsWith("0x2") ? { [usdcL]: 5_000_000n } : {} }),
    ethUsd: async () => 3400,
  });
  return { sent };
}

test("Morpho: a failed simulation is recorded and nothing is sent; a passing one is sent in order, each confirmed, with the APY and the interest", async () => {
  const bad = morphoWorld({ prepared: { ...goodDeposit(), warnings: [{ level: "error", code: "SIMULATION_REVERTED", message: "reverted" }] } });
  const r1 = await morphoMove("deposit", 5, { reason: "test" });
  assert.equal(r1.ok, false);
  assert.equal(r1.check.ok, false);
  assert.match(r1.check.reason!, /simulation failed/);
  assert.deepEqual(bad.sent, [], "nothing sent");
  assert.equal((await state.listRange<MorphoRun>(MORPHO_RUNS_KEY)).length, 1, "the refusal is recorded");

  const cliFail = morphoWorld({ prepared: { error: "Requested withdraw amount exceeds current vault liquidity. maxWithdraw: 0 (0 USDC)" } });
  const r2 = await morphoMove("withdraw", 5, { reason: "test" });
  assert.match(r2.check.reason!, /^prepare-withdraw failed: INVALID_INPUT: Requested withdraw amount exceeds/);
  assert.deepEqual(cliFail.sent, []);

  const good = morphoWorld({ prepared: goodDeposit() });
  const r3 = await morphoMove("deposit", 5, { reason: "idle USDC after the select", runId: "s1" });
  assert.equal(r3.ok, true);
  assert.deepEqual(good.sent, [usdcL, cfg.contracts.bundler3.toLowerCase()], "the approval, then the deposit");
  assert.equal(r3.movedUsd, 5);
  assert.equal(r3.apy, 0.0434);
  assert.equal(r3.principalUsd, 5);
  assert.equal(r3.assetsAfterUsd, 5.0001);
  assert.equal(r3.interestUsd, 0.0001);
  assert.equal(r3.gasUsd, 0.0068, "two receipts × 1e12 wei × $3400");
});

test("Morpho: what is deposited after a select — the wallet keeps the reserve, the day's data left and the next buy", () => {
  const b = { usdc: 100, reserveUsdc: 10, dataLeftUsd: 0.45, nextBuyUsd: 50, morphoUsd: 0, gasUsd: 0.02, minUsd: 1 };
  assert.deepEqual([morphoPlan(b, true).action, morphoPlan(b, true).amountUsd], ["deposit", 39.55]);
  assert.equal(morphoPlan({ ...b, usdc: 61 }, true).action, "none", "$0.55 to spare is below the $1 minimum");
  assert.equal(morphoPlan(b, false).action, "none", "TRADING_MORPHO=false");
  const short = morphoPlan({ ...b, usdc: 40, morphoUsd: 30 }, true);
  assert.deepEqual([short.action, short.amountUsd], ["withdraw", 20.45], "the wallet is short of what it keeps: taken back");
  assert.equal(morphoPlan({ ...b, usdc: 40, morphoUsd: 0.01 }, true).action, "none", "a cent left in Morpho is not worth a transaction");
});

test("a live Base buy waits for the Morpho withdrawal: not confirmed → not bought; confirmed → withdrawn, then bought", async () => {
  process.env.TRADING_DRY_RUN = "false";
  const buyCbBtc = (q: string) => ({ action: "buy", token: CBBTC, amount_usd: 20, claims: [claimFrom(q, "cbBTC can be sold back", "aa.roundtrip.cbBTC.loss_pct")] });
  try {
    const calls: string[] = [];
    setup({ calls, open: true, claude: buyCbBtc });
    setSelectDepsForTest({
      morphoAssets: async () => 40,
      withdrawForBuy: async (usd) => {
        calls.push(`withdraw:${usd}`);
        return { ok: false, run: { id: "m1", amountUsd: usd, txs: [], check: { ok: false, reason: "simulation failed: X" } } as any, note: "withdrawal from Morpho not confirmed (simulation failed: X)" };
      },
    });
    const r = (await selectCycle({}))!;
    assert.equal(r.dryRun, false);
    assert.equal(r.room!.maxBuyNowUsd, 50, "USDC in Morpho counts toward what can be bought");
    assert.ok(calls.includes("withdraw:20"));
    assert.ok(!calls.some((c) => c.startsWith("swap:")), "no swap before the withdrawal is confirmed");
    assert.match(r.plan!.refused!, /withdrawal from Morpho not confirmed/);
    assert.equal(r.position, null);
    assert.equal(r.morpho!.beforeBuy!.ok, false);

    const calls2: string[] = [];
    setup({ calls: calls2, open: true, claude: buyCbBtc });
    setSelectDepsForTest({
      morphoAssets: async () => 40,
      withdrawForBuy: async (usd) => {
        calls2.push(`withdraw:${usd}`);
        return { ok: true, run: { id: "m2", amountUsd: usd, txs: [{ hash: "0xw" }], check: { ok: true, reason: null } } as any, note: `$${usd.toFixed(2)} withdrawn from Morpho, confirmed` };
      },
    });
    const r2 = (await selectCycle({}))!;
    const wi = calls2.indexOf("withdraw:20");
    const si = calls2.indexOf("swap:buy:20");
    assert.ok(wi >= 0 && si > wi, `withdrawn, then bought (${calls2.join(", ")})`);
    assert.equal(r2.position!.costUsd, 20);
    assert.equal(r2.position!.source, "major");
    assert.deepEqual(r2.morpho!.beforeBuy!.txs, ["0xw"]);
  } finally {
    delete process.env.TRADING_DRY_RUN;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

/* ── the public decision log ────────────────────────────────────────────── */

test("decision log: each live cycle with its candidates and sources, the claims with the data cited and its tx, the check; a stop before Claude with its step and counts; Morpho in the same list; feeds", () => {
  const sel = (o: Record<string, any>) => ({ kind: "select", dryRun: false, research: { bought: [], skipped: [] }, candidates: [], notes: [], sellability: [], decision: { action: "none", token: null, symbol: null, sizeUsd: 0, reason: "", usedData: [], unusedData: [], llm: null }, plan: null, swap: null, position: null, ...o }) as any;
  const decided = sel({
    id: "2026-12-23T19:00:00.000Z-select",
    at: "2026-12-23T19:00:00.000Z",
    candidates: [{ token: CBBTC, symbol: "cbBTC", rank: 0, info: "", source: "major" }, { token: "0xb2", symbol: "NVDAc", rank: 0, info: "", source: "stocks" }],
    funnel: { stage: "claude", claude: true, trending: 20, filtersPassed: 3, majorsRanked: 5, stocksSeen: 11, stocksPassed: 9, nansenAdded: 0, roundTrips: 6, roundTripsPassed: 5, candidates: 2 },
    decision: {
      action: "none", token: null, symbol: null, sizeUsd: 0, reason: "flows are negative", usedData: [], unusedData: [], llm: { model: "m" },
      claims: [{ claim: "Top-PnL wallets sold <script>", citations: [{ id: "nansen.flow_intelligence.cbBTC.data.0.top_pnl_net_flow_usd", value: "-89389.8" }] }],
      citations: [{ id: "nansen.flow_intelligence.cbBTC.data.0.top_pnl_net_flow_usd", cited: "-89389.8", stored: -89389.84, seller: "Nansen", endpoint: "/api/v1/tgm/flow-intelligence", tx: "0x" + "96".repeat(32), paid: "x402", usd: 0.01 }],
      citationCheck: { rule: "r", retried: false, result: "ok", attempts: [{ ok: true, failures: [] }] },
    },
    morpho: { beforeBuy: null, after: { plan: { action: "deposit", amountUsd: 39.55, reason: "idle", basis: {} }, run: { id: "m", ok: true, action: "deposit", amountUsd: 39.55, txs: ["0x1"], error: null } } },
  });
  const stopped = sel({ id: "2026-12-23T16:00:00.000Z-select-solana", at: "2026-12-23T16:00:00.000Z", chain: "solana", notes: ["none of 20 trending pools passed the filters"], funnel: { stage: "none of 20 trending pools passed the filters", claude: false, trending: 20, filtersPassed: 0, majorsRanked: 6, stocksSeen: null, stocksPassed: null, nansenAdded: null, roundTrips: 0, roundTripsPassed: 0, candidates: 0 } });
  const mo: MorphoRun = { kind: "morpho", id: "2026-12-23T19:01:00.000Z-morpho-deposit", at: "2026-12-23T19:01:00.000Z", day: "2026-12-24", action: "deposit", reason: "idle USDC after the select", runId: decided.id, vault: { address: cfg.vault.address, name: cfg.vault.name }, amountUsd: 39.55, apy: 0.0434, tvlUsd: 297e6, summary: "", check: { ok: true, reason: null }, txs: [{ description: "Approve", to: USDC, circleId: "c", state: "CONFIRMED", hash: "0x" + "11".repeat(32), ok: true, gasUsd: 0.003 }], ok: true, movedUsd: 39.55, gasUsd: 0.003, assetsBeforeUsd: 0, assetsAfterUsd: 39.55, principalUsd: 39.55, interestUsd: 0, error: null };
  const log = buildLog({ selects: [stopped, decided, sel({ id: "dry", at: "2026-12-23T20:00:00.000Z", dryRun: true })], exits: [], morpho: [mo] });
  assert.deepEqual(log.map((e) => e.kind), ["morpho", "select", "select"], "newest first; dry runs left out");
  const d = log[1];
  assert.equal(d.day, "2026-12-24", "JST day");
  assert.deepEqual(d.candidates!.map((c) => c.source), ["主要銘柄", "株式トークン"]);
  assert.equal(d.claims![0].cites[0].txUrl, `https://basescan.org/tx/0x${"96".repeat(32)}`);
  assert.equal(d.claims![0].cites[0].seller, "Nansen");
  assert.equal(d.check!.result, "ok");
  assert.match(d.morphoNote!, /Morpho に預け入れ \$39\.55/);
  const s = log[2];
  assert.equal(s.stage!.claude, false);
  assert.equal(s.stage!.text, "none of 20 trending pools passed the filters");
  assert.equal(s.stage!.counts.filters_passed, 0);
  assert.equal(s.title, "Solana 選定：Claude を呼ぶ前に停止");
  const html = dayPage("2026-12-24", log, ["2026-12-24"]);
  assert.ok(html.includes("&lt;script&gt;") && !html.includes("<script>"), "Claude's text is escaped");
  assert.ok(html.includes("止まった段"));
  assert.ok(html.includes("Steakhouse Prime USDC"));
  const feed = jsonFeed(log) as any;
  assert.equal(feed.version, "https://jsonfeed.org/version/1.1");
  assert.equal(feed.items.length, 3);
  assert.match(feed.items[1].url, /^https:\/\/aa\.x402jp\.com\/decisions\/2026-12-24#/);
  const rss = rssFeed(log);
  assert.match(rss, /^<\?xml version="1\.0" encoding="UTF-8"\?><rss version="2\.0">/);
  assert.equal((rss.match(/<item>/g) ?? []).length, 3);
});

test("Claude out of credit: the cycle records it, and the next cycles buy no data until a tiny call answers again", async () => {
  const calls: string[] = [];
  const { bought } = setup({ calls, open: true, claude: () => ({}) });
  setSelectDepsForTest({
    claude: () => ({ beta: { messages: { parse: async () => { throw new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'); } } } }) as any,
  });
  let probes = 0;
  let answers = false;
  setSelectDepsForTest({ claudeProbe: async () => { probes++; return answers ? { ok: true, error: null } : { ok: false, error: "400 Your credit balance is too low to access the Anthropic API." }; } });
  try {
    const r1 = (await selectCycle({}))!;
    assert.match(r1.decision.reason, /credit balance is too low/);
    const n = bought.length;
    assert.ok(n > 0, "the first cycle bought its data before Claude failed");
    const r2 = (await selectCycle({}))!;
    assert.equal(probes, 1);
    assert.equal(bought.length, n, "no data bought while Claude is out of credit");
    assert.match(r2.notes.at(-1)!, /^Claude unavailable \(400 Your credit balance is too low/);
    answers = true;
    const r3 = (await selectCycle({}))!;
    assert.ok(bought.length > n, "data bought again once Claude answers");
    assert.ok(r3.notes.includes("Claude answers again: data bought as usual"));
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});
