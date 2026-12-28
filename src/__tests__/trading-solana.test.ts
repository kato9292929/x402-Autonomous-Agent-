/** Solana chain: trending on Solana, Jupiter round trips, Circle-signed Jupiter orders, Token-2022, the per-chain ledger. */
process.env.TRADING_NANSEN = "false";
process.env.TRADING_TRENDING = "true"; // these tests cover the trending path (off by default since 2026-12-22)
process.env.TRADING_CITE_NONPRICE = "false"; // trending tokens have no EDINET402 filings; Nansen is off in most of these tests
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join } from "path";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.TRADING_DRY_RUN;
process.env.CIRCLE_SOLANA_WALLET_ID = "sol-w-1";
process.env.CIRCLE_SOLANA_WALLET_ADDRESS = "7PVToVBASYgo7c7BfqdditPgud1xnDrSpCgCBaQyL6tY";

import { parseTrending, filterPools, trendingTarget, tokenInfoTarget, coingeckoBase } from "../trading/trending";
import { settings } from "../trading/config";
import { chainOps, jupRoundTrip, solanaOps, SOL_USDC, WSOL, type ChainOps } from "../trading/chains";
import { executeJupiterSwap, setJupiterPacingForTest, signOrderTransaction } from "../trading/jupiter";
import { SOLANA_MAINNET } from "../probe/svm-client";
import { selectCycle, setSelectDepsForTest, positions, exitPosition } from "../trading/select";
import { setTradingDepsForTest } from "../trading/agent";
import { buildTokenLedger } from "../store/event-ledger";
import { claimFrom } from "./cite-helper";
import { setSmartMoneyForTest, DEFAULT_SMART_MONEY } from "../trading/nansen";
import * as state from "../trading/state";

setJupiterPacingForTest(0);
const W = "7PVToVBASYgo7c7BfqdditPgud1xnDrSpCgCBaQyL6tY";
const fixture = JSON.parse(readFileSync(join(__dirname, "../../src/__tests__/fixtures-jupiter-order.json"), "utf8")) as { transaction: string; requestId: string };
/** A stand-in for the Circle signer: a fixed 64-byte signature for the taker. */
const fakeSigner = { address: W, signTransactions: async (txs: readonly unknown[]) => txs.map(() => ({ [W]: new Uint8Array(64).fill(9) })) } as any;

const MINT = "MoRPhoTokenMint1111111111111111111111111111";
const solTrending = {
  data: [
    {
      id: `solana_PoolAddrCaseSensitive111111111111111111111`,
      type: "pool",
      attributes: { address: "PoolAddrCaseSensitive111111111111111111111", name: "MOR / USDC", pool_created_at: "2026-10-01T00:00:00Z", reserve_in_usd: "900000", volume_usd: { h24: "2000000" }, price_change_percentage: { h1: "1", h24: "4" }, community_sus_report: 0, base_token_price_usd: "1.2" },
      relationships: { base_token: { data: { id: `solana_${MINT}`, type: "token" } }, quote_token: { data: { id: `solana_${SOL_USDC}`, type: "token" } }, dex: { data: { id: "raydium-clmm", type: "dex" } } },
    },
    {
      id: "solana_OtherPool11111111111111111111111111111",
      type: "pool",
      attributes: { address: "OtherPool11111111111111111111111111111", name: "X / USDT", pool_created_at: "2026-10-01T00:00:00Z", reserve_in_usd: "900000", volume_usd: { h24: "2000000" }, community_sus_report: 0 },
      relationships: { base_token: { data: { id: "solana_XTokenMint", type: "token" } }, quote_token: { data: { id: "solana_Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", type: "token" } }, dex: { data: { id: "orca", type: "dex" } } },
    },
  ],
  included: [
    { id: `solana_${MINT}`, type: "token", attributes: { address: MINT, symbol: "MOR", name: "Mor", decimals: 6 } },
    { id: `solana_${SOL_USDC}`, type: "token", attributes: { address: SOL_USDC, symbol: "USDC", name: "USD Coin", decimals: 6 } },
  ],
};

test("Solana trending: addresses keep their case; quote tokens are USDC or SOL; requests go to networks/solana", () => {
  const ps = parseTrending(solTrending, new Date("2026-12-07T12:00:00Z"), "solana");
  assert.equal(ps[0].base.address, MINT);
  assert.equal(ps[0].address, "PoolAddrCaseSensitive111111111111111111111");
  assert.equal(ps[0].network, "solana");
  const cfg = settings({});
  const f = filterPools(ps, cfg.filters, { network: "solana", quotes: new Set([SOL_USDC, WSOL]) });
  assert.deepEqual(f.passed.map((p) => p.base.symbol), ["MOR"]);
  assert.equal(f.counts.quote_token, 1, "USDT quote is not USDC or SOL");
  assert.equal(filterPools(ps, cfg.filters).counts.network, 2, "Base filters drop Solana pools");
  const base = coingeckoBase([{ id: "cg", operator: "CoinGecko", operator_key: "k", host: "pro-api.coingecko.com", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0x1", category: "data", reasons: { listed_in: ["known_company"] }, last: { ts: new Date().toISOString(), date: "x", category: "C3", v1_category: "as_described", network: "eip155:8453", amount: "5000", request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0x0000000000000000000000000000000000000001", values: [] } } }], new Map(), new Date())!;
  const sol = solanaOps(cfg).dataTarget(base);
  assert.equal(sol.network, SOLANA_MAINNET, "paid on Solana");
  assert.ok(trendingTarget(sol, "solana").request.url.includes("/onchain/networks/solana/trending_pools?"));
  assert.ok(tokenInfoTarget(sol, MINT, "solana").request.url.includes(`/onchain/networks/solana/tokens/${MINT}?include=top_pools`), "mint case kept");
});

/** Jupiter /order stand-in: buy gives 2 tokens per USDC unit; sell gives back 0.5 × (1 − loss). */
const jupFake = (o: { lossBp?: number; noRoute?: boolean; tx?: string; executed?: any[] } = {}) => async (url: string, init?: any) => {
  const u = String(url);
  if (u.includes("/swap/v2/order")) {
    if (o.noRoute) return new Response(JSON.stringify({ errorCode: 2, errorMessage: "No routes found", outAmount: "0" }));
    const q = new URL(u).searchParams;
    const amt = BigInt(q.get("amount")!);
    const buy = q.get("inputMint") === SOL_USDC;
    const out = buy ? amt * 2n : ((amt / 2n) * BigInt(10_000 - (o.lossBp ?? 20))) / 10_000n;
    return new Response(JSON.stringify({ requestId: "req-1", inAmount: String(amt), outAmount: String(out), otherAmountThreshold: String((out * 99n) / 100n), router: "metis", routePlan: [{ swapInfo: { label: "Whirlpool" } }], transaction: q.get("taker") ? o.tx ?? fixture.transaction : null, signatureFeeLamports: 5000, prioritizationFeeLamports: 100000, rentFeeLamports: 2039280, rentFeePayer: W, gasless: false }));
  }
  if (u.includes("/swap/v2/execute")) {
    const b = JSON.parse(init.body);
    o.executed?.push(b);
    return new Response(JSON.stringify({ status: "Success", signature: "5igSoLaNaSig", slot: "300000000", code: 0, totalInputAmount: "1000000", totalOutputAmount: "2000000" }));
  }
  if (u.includes("/price/v3")) return new Response(JSON.stringify({ [WSOL]: { usdPrice: 200, liquidity: 1e9 } }));
  return null;
};

test("Jupiter round trip: quotes only; the loss limit decides; no route fails", async () => {
  const f = (async (u: string, i: any) => (await jupFake({ lossBp: 20 })(u, i)) ?? new Response("{}", { status: 404 })) as typeof fetch;
  const ok = await jupRoundTrip({ address: MINT, symbol: "MOR", name: null, decimals: 6 }, { testUsd: 5, maxLossPct: 1.5, slippagePct: 1, key: null, fetchImpl: f });
  assert.equal(ok.ok, true);
  assert.equal(ok.venue, "jupiter");
  assert.equal(ok.lossPct, 0.2);
  assert.equal(ok.route.buy, "Whirlpool");
  const lossy = await jupRoundTrip({ address: MINT, symbol: "MOR", name: null, decimals: 6 }, { testUsd: 5, maxLossPct: 1.5, slippagePct: 1, key: null, fetchImpl: (async (u: string, i: any) => (await jupFake({ lossBp: 300 })(u, i))!) as typeof fetch });
  assert.equal(lossy.ok, false);
  assert.match(lossy.reason, /loses 3%/);
  const none = await jupRoundTrip({ address: MINT, symbol: "MOR", name: null, decimals: 6 }, { testUsd: 5, maxLossPct: 1.5, slippagePct: 1, key: null, fetchImpl: (async (u: string, i: any) => (await jupFake({ noRoute: true })(u, i))!) as typeof fetch });
  assert.equal(none.ok, false);
  assert.match(none.reason, /no buy quote/);
});

test("Jupiter swap: the order's transaction is signed by the taker (Circle) — a dry run stops there; a live one goes to /execute", async () => {
  const executed: any[] = [];
  const f = (async (u: string, i: any) => (await jupFake({ executed })(u, i))!) as typeof fetch;
  const plan = { side: "buy" as const, tokenIn: SOL_USDC, tokenOut: MINT, amountIn: 1_000_000n, usd: 1 };
  const dry = await executeJupiterSwap(plan, { wallet: W, signer: fakeSigner, key: null, slippagePct: 1, dryRun: true, solUsd: async () => 200, fetchImpl: f });
  assert.equal(dry.error, undefined);
  assert.equal(dry.permitSigned, true, "signed in the dry run");
  assert.equal(dry.venue, "jupiter");
  assert.equal(executed.length, 0, "/execute is not called in a dry run");
  assert.ok(Math.abs(dry.quote!.gasFeeUsd! - 0.000105 * 200) < 1e-9);
  assert.ok(dry.notes.some((n) => /rent 0\.002039 SOL/.test(n)));

  const live = await executeJupiterSwap(plan, { wallet: W, signer: fakeSigner, key: null, slippagePct: 1, dryRun: false, solUsd: async () => 200, txFee: async () => ({ feeLamports: 105000, slot: 300000001 }), fetchImpl: f });
  assert.equal(live.error, undefined);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].requestId, "req-1");
  const { signed } = await signOrderTransaction(fixture.transaction, fakeSigner);
  assert.equal(executed[0].signedTransaction, signed, "the signed transaction is sent unchanged");
  assert.equal(live.circle!.txHash, "5igSoLaNaSig");
  assert.equal(live.receipt!.amountOut, "2000000");
  assert.equal(live.receipt!.gasEth, 0.000105, "fee in SOL");
});

test("signing refuses a transaction that does not ask the taker to sign", async () => {
  const other = { ...fakeSigner, address: "11111111111111111111111111111111" };
  await assert.rejects(() => signOrderTransaction(fixture.transaction, other), /does not ask/);
});

/** Solana RPC stand-in: balances and Token-2022 facts. */
const rpcFake = (o: { usdc: number; sol: number; paused?: boolean }) => async (url: string, init?: any) => {
  if (!init?.body) return null;
  let b: any;
  try {
    b = JSON.parse(init.body);
  } catch {
    return null;
  }
  if (b.jsonrpc !== "2.0") return null;
  if (b.method === "getTokenAccountsByOwner") {
    const mint = b.params[1].mint;
    const amount = mint === SOL_USDC ? String(o.usdc * 1e6) : "0";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount } } } } } }] } }));
  }
  if (b.method === "getBalance") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: o.sol * 1e9 } }));
  if (b.method === "getAccountInfo")
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", data: { program: "spl-token-2022", parsed: { info: { freezeAuthority: "Frz", extensions: [{ extension: "pausableConfig", state: { paused: !!o.paused } }, { extension: "permanentDelegate", state: { delegate: "Dlg" } }, { extension: "scaledUiAmountConfig", state: { multiplier: "1.0057" } }] } } } } } }));
  return null;
};

function solanaCycleSetup(o: { usdc: number; sol: number; paused?: boolean; claudeUsd?: number }) {
  state.resetMemoryState();
  process.env.ANTHROPIC_API_KEY = "test";
  setTradingDepsForTest({
    loadSources: async () =>
      ({ items: [{ id: "cg", operator: "CoinGecko", operator_key: "k", host: "pro-api.coingecko.com", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0x1", category: "data", reasons: { listed_in: ["known_company"] }, last: { ts: new Date().toISOString(), date: "x", category: "C3", v1_category: "as_described", network: "eip155:8453", amount: "5000", request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0x0000000000000000000000000000000000000001", values: [] } } }], generatedAt: null, catalog: new Map() }) as any,
  });
  const asked: Array<{ url: string; network: string }> = [];
  const prompts: string[] = [];
  setSelectDepsForTest({
    x402Client: () => ({}) as any,
    research: async (list) => ({
      bought: list.map(({ key, target }) => {
        asked.push({ url: target.request.url, network: target.network });
        const json = key === "trending" ? solTrending : { data: { attributes: { symbol: "MOR" } } };
        return { key, json, body: JSON.stringify(json), record: { host: target.host, request: target.request, verdict: "as_described", verdict_reason: "ok", quoted_usd: 0.005, amount_usd: 0.005, tx: "solTx", network: SOLANA_MAINNET, checks: [] } as any };
      }),
      spentUsd: 0.005 * list.length,
      pendingUsd: 0,
      skipped: [],
    }),
    claude: () =>
      ({ beta: { messages: { parse: async (p: any) => { prompts.push(p.system + "\n" + p.messages[0].content); const parsed = { action: "buy", token: MINT, amount_usd: o.claudeUsd ?? 2, claims: [claimFrom(p.messages[0].content, "MOR can be sold back cheaply", "aa.roundtrip.MOR.loss_pct")] }; return { model: p.model, stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 400 }, content: [], parsed_output: parsed }; } } } }) as any,
    market: () => ({ open: false, reason: "weekend", nyDate: "2026-12-12" }),
    // The real Solana ops, with the Circle signer replaced by the stand-in.
    chain: (id, cfg) => {
      if (id !== "solana") return chainOps(id, cfg);
      const real = solanaOps(cfg);
      const c: ChainOps = {
        ...real,
        swap: async (plan, _v, dryRun) => executeJupiterSwap(plan, { wallet: W, signer: fakeSigner, key: null, slippagePct: cfg.solana.slippagePct, dryRun, solUsd: async () => 200 }),
      };
      return c;
    },
  });
  const executed: any[] = [];
  const jf = jupFake({ executed });
  const rf = rpcFake(o);
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string, i: any) => (await jf(u, i)) ?? (await rf(u, i)) ?? new Response("{}", { status: 404 })) as typeof fetch;
  return { asked, prompts, executed, restore: () => { globalThis.fetch = real; delete process.env.ANTHROPIC_API_KEY; } };
}

test("Solana select cycle (dry run): data paid on Solana, Jupiter round trip, Claude told it is Solana, Circle-signed order, paper position", async () => {
  const t = solanaCycleSetup({ usdc: 15, sol: 0.2 });
  try {
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.equal(r.chain, "solana");
    assert.ok(r.id.endsWith("-select-solana"));
    assert.ok(t.asked.every((a) => a.network === SOLANA_MAINNET), "every data purchase is set to pay on Solana");
    assert.ok(t.asked[0].url.includes("/networks/solana/trending_pools"));
    assert.equal(r.filters!.passed, 1);
    assert.equal(r.sellability[0].venue, "jupiter");
    assert.ok(r.notes.some((n) => /stocks not considered: xStocks off/.test(n)), "xStocks off by default");
    assert.match(t.prompts[0], /autonomous agent on Solana/);
    assert.equal(r.decision.action, "buy");
    assert.equal(r.swap!.venue, "jupiter");
    assert.equal(r.swap!.permitSigned, true);
    assert.equal(t.executed.length, 0);
    assert.equal(r.reserve.reserveNative!.symbol, "SOL");
    assert.equal(r.reserve.nativeAtStart, 0.2);
    assert.deepEqual(r.token2022!.extensions, ["pausableConfig", "permanentDelegate", "scaledUiAmountConfig"]);
    assert.equal(r.token2022!.permanentDelegate, "Dlg");
    const pos = await positions(true, "solana");
    assert.equal(pos.length, 1);
    assert.equal(pos[0].chain, "solana");
    assert.equal(pos[0].token, MINT, "mint case kept");
    assert.equal((await positions(true, "base")).length, 0, "Base positions are apart");
    // A manual sell of the paper position goes back through Jupiter.
    const x = (await exitPosition(MINT, "manual", { dryRun: true, chain: "solana" }))!;
    assert.equal(x.chain, "solana");
    assert.equal(x.swap!.venue, "jupiter");
    assert.ok(x.realizedUsd !== null);
    assert.equal((await positions(true, "solana")).length, 0);
  } finally {
    t.restore();
  }
});

test("Solana caps: SOL below the reserve, and a paused Token-2022 mint (blocked), are not bought", async () => {
  let t = solanaCycleSetup({ usdc: 15, sol: 0.01 });
  try {
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.ok(r.notes.some((n) => /SOL 0\.010000 is below the 0\.05 SOL kept for fees: nothing could be bought, no data bought/.test(n)), "stops before buying data");
    assert.equal(r.research.bought.length, 0);
    assert.equal(r.swap, null);
  } finally {
    t.restore();
  }
  t = solanaCycleSetup({ usdc: 15, sol: 0.2, paused: true });
  try {
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.match(r.plan!.refused!, /paused/);
    assert.ok(Object.keys(await state.hashGetAll("trading:sol:blocked")).includes(MINT));
  } finally {
    t.restore();
  }
  t = solanaCycleSetup({ usdc: 5.02, sol: 0.2 });
  try {
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.match(r.notes[0], /leaves less than \$0\.05 above the \$5 reserve/, "Solana has its own USDC reserve");
  } finally {
    t.restore();
  }
});

test("a manual force of a token outside the candidates: round-trip check, then the caps; Claude is not asked", async () => {
  const t = solanaCycleSetup({ usdc: 15, sol: 0.2 });
  const OTHER = "OtherMint1111111111111111111111111111111111";
  try {
    const r = (await selectCycle({ chain: "solana", force: { token: OTHER, usd: 1, symbol: "OTH" } }))!;
    assert.ok(r.notes.some((n) => /outside the candidates/.test(n)));
    assert.equal(t.prompts.length, 0, "no Claude call for a forced buy");
    assert.equal(r.decision.action, "buy");
    assert.equal(r.decision.token, OTHER);
    assert.equal(r.plan!.usd, 1);
    assert.equal(r.swap!.venue, "jupiter");
    assert.equal(r.position!.source, "manual");
    const over = (await selectCycle({ chain: "solana", force: { token: "Another1111111111111111111111111111111111111", usd: 60 } }))!;
    assert.match(over.plan!.refused!, /per-buy cap \$50/);
    const reserve = (await selectCycle({ chain: "solana", force: { token: "Another1111111111111111111111111111111111111", usd: 10.5 } }))!;
    assert.match(reserve.plan!.refused!, /below the \$5 reserve/);
  } finally {
    t.restore();
  }
});

test("xStocks off: one reaching the Solana trending list is dropped (stocks_off), whatever the market hours", () => {
  const xs = { ...solTrending.data[0], id: "solana_XsPool111111111111111111111111111111111", attributes: { ...solTrending.data[0].attributes, address: "XsPool111111111111111111111111111111111", name: "SPCXx / USDC" }, relationships: { ...solTrending.data[0].relationships, base_token: { data: { id: "solana_Xs3oZwbHvqis4NYcf4YKWmEia2eC84wSiVrcYcTqpH8", type: "token" } } } };
  const json = { data: [xs], included: [...solTrending.included, { id: "solana_Xs3oZwbHvqis4NYcf4YKWmEia2eC84wSiVrcYcTqpH8", type: "token", attributes: { address: "Xs3oZwbHvqis4NYcf4YKWmEia2eC84wSiVrcYcTqpH8", symbol: "SPCXx", name: "SpaceX xStock", decimals: 8, coingecko_coin_id: null } }] };
  const ps = parseTrending(json, new Date("2026-12-07T12:00:00Z"), "solana");
  const ops = solanaOps(settings({}));
  assert.equal(ops.stocksAllowed, false);
  assert.equal(ops.isStock(ps[0].base), true, "recognised by its name");
  const f = filterPools(ps, settings({}).filters, { network: "solana", quotes: new Set([SOL_USDC, WSOL]), isStock: (t) => ops.isStock(t), stocksAllowed: ops.stocksAllowed, marketOpen: true });
  assert.equal(f.passed.length, 0);
  assert.equal(f.counts.stocks_off, 1);
  const on = solanaOps(settings({ TRADING_SOL_STOCKS: "true" }));
  assert.equal(filterPools(ps, settings({}).filters, { network: "solana", quotes: new Set([SOL_USDC, WSOL]), isStock: (t) => on.isStock(t), stocksAllowed: on.stocksAllowed, marketOpen: true }).passed.length, 1, "allowed once xStocks are on");
});

test("ledger per chain: records without a chain are Base", () => {
  const sel = (chain: string | undefined, data: number) => ({ kind: "select", chain, dryRun: true, research: { spentUsd: data, pendingUsd: 0 }, decision: { llm: null }, position: null, swap: null, gasUsd: null }) as any;
  const selects = [sel(undefined, 0.02), sel("solana", 0.015), sel("solana", 0.01)];
  assert.equal(buildTokenLedger(selects, [], [], "base").paper.dataUsd, 0.02);
  assert.equal(buildTokenLedger(selects, [], [], "solana").paper.dataUsd, 0.025);
  assert.equal(buildTokenLedger(selects, [], []).paper.dataUsd, 0.045);
});

test("chains: base and solana run by default; TRADING_CHAINS picks", () => {
  assert.deepEqual(settings({}).chains, ["base", "solana"]);
  assert.deepEqual(settings({ TRADING_CHAINS: "base" }).chains, ["base"]);
  assert.deepEqual(settings({ TRADING_CHAINS: "solana" }).chains, ["solana"]);
  assert.equal(settings({}).solana.reserveSol, 0.05);
  assert.equal(settings({}).solana.maxRoundTripLossPct, 1.5);
  assert.equal(settings({}).solana.stocks, false);
  assert.equal(settings({}).solana.dryRun, true);
  assert.equal(settings({ TRADING_SOL_DRY_RUN: "false" }).solana.dryRun, false, "Solana can go live alone");
  assert.equal(settings({ TRADING_SOL_DRY_RUN: "false" }).dryRun, true, "Base stays dry");
  assert.equal(settings({ TRADING_DRY_RUN: "false" }).solana.dryRun, false, "unset follows TRADING_DRY_RUN");
});

test("caps across chains: Base positions count against the one $100 total and the 4-token limit; a smaller amount is quoted again", async () => {
  const basePos = (token: string, costUsd: number) => ({ token, symbol: token.slice(2, 6), decimals: 18, pool: "", dryRun: true, amount: "1", costUsd, gasUsd: 0, openedAt: new Date().toISOString(), runId: "x", last: null });
  // $90 held on Base: Solana may buy at most $10, so Claude's $20 is refused, not cut down.
  let t = solanaCycleSetup({ usdc: 100, sol: 0.2, claudeUsd: 20 });
  try {
    await state.hashSet("trading:positions:paper", "0xb1", basePos("0xb1", 90));
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.equal(r.room!.heldCostUsd, 90);
    assert.equal(r.room!.maxBuyNowUsd, 10);
    assert.equal(r.sellability[0].testUsd, 10, "round trips quoted at the $10 left");
    assert.match(t.prompts[0], /`aa\.limits\.held_total_cost_usd` = 90\n/);
    assert.match(t.prompts[0], /`aa\.limits\.max_buy_now_usd` = 10\n/);
    assert.match(r.plan!.refused!, /would take positions on all chains to \$110\.00 at cost \(max \$100\)/);
    assert.equal(r.swap, null);
  } finally {
    t.restore();
  }
  // Within the room: $5 of the $10 is quoted again at $5, then bought.
  t = solanaCycleSetup({ usdc: 100, sol: 0.2, claudeUsd: 5 });
  try {
    await state.hashSet("trading:positions:paper", "0xb1", basePos("0xb1", 90));
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.equal(r.plan!.refused, null);
    assert.equal(r.plan!.quotedUsd, 5);
    assert.deepEqual(r.sellability.map((s) => s.testUsd), [10, 5]);
    assert.equal(r.position!.costUsd, 5);
  } finally {
    t.restore();
  }
  // Four tokens held across the chains: nothing bought, no data bought.
  t = solanaCycleSetup({ usdc: 100, sol: 0.2 });
  try {
    for (const k of ["0xb1", "0xb2", "0xb3"]) await state.hashSet("trading:positions:paper", k, basePos(k, 5));
    await state.hashSet("trading:sol:positions:paper", "SolHeld", { ...basePos("SolHeld", 5), chain: "solana" });
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.match(r.notes[0], /4 tokens held across chains \(max 4\)/);
    assert.equal(r.research.bought.length, 0);
  } finally {
    t.restore();
  }
  // The per-buy cap: never more than $50 whatever Claude proposes.
  t = solanaCycleSetup({ usdc: 200, sol: 0.2, claudeUsd: 51 });
  try {
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.equal(r.room!.maxBuyNowUsd, 50);
    assert.match(r.plan!.refused!, /over the per-buy cap \$50/);
    assert.equal(r.swap, null);
  } finally {
    t.restore();
  }
});

test("select cycle with Nansen (dry run): the tracking list, a tracked trader's buy becomes a candidate, Nansen beside CoinGecko for Claude, data per seller", async () => {
  const TRK = "TrackedMint1111111111111111111111111111111111";
  const NET = "NetflowMint111111111111111111111111111111111";
  const A = "WalletA1111111111111111111111111111111111111";
  const tokenInfo = (mint: string, sym: string, reserve: string) => ({
    data: { id: `solana_${mint}`, type: "token", attributes: { address: mint, symbol: sym, name: sym, decimals: 6, price_usd: "2" } },
    included: [{ id: `solana_Pool${sym}`, type: "pool", attributes: { address: `Pool${sym}`, name: `${sym} / USDC`, pool_created_at: "2026-10-01T00:00:00Z", reserve_in_usd: reserve, volume_usd: { h24: "900000" }, base_token_price_usd: "2", price_change_percentage: { h1: "1", h24: "3" } }, relationships: { base_token: { data: { id: `solana_${mint}`, type: "token" } }, quote_token: { data: { id: `solana_${SOL_USDC}`, type: "token" } }, dex: { data: { id: "orca", type: "dex" } } } }],
  });
  const lbRows = (rows: Array<[string, number, number]>) => ({ data: rows.map(([address, realized_pnl_usd, n_trades]) => ({ address, address_label: "Smart Trader", realized_pnl_usd, total_pnl_usd: realized_pnl_usd, win_rate: 0.6, n_trades })) });
  const recent = new Date(Date.now() - 3_600_000).toISOString().replace("Z", "");
  const answers: Record<string, unknown> = {
    nansen_pnl_leaderboard_30d: lbRows([[A, 9000, 40], ["WalletB", 8000, 30]]),
    nansen_pnl_leaderboard_90d: lbRows([[A, 30000, 120], ["WalletC", 20000, 90]]),
    nansen_dex_trades: { data: [{ chain: "solana", block_timestamp: recent, transaction_hash: "sig1", trader_address: A, trader_address_label: "Smart Trader", token_bought_address: TRK, token_bought_symbol: "TRK", token_sold_address: SOL_USDC, trade_value_usd: 25000 }] },
    nansen_netflow: { data: [{ token_address: NET, token_symbol: "NET", net_flow_24h_usd: 400000 }, { token_address: MINT, token_symbol: "MOR", net_flow_24h_usd: 900000 }] },
    "token_info:TRK": tokenInfo(TRK, "TRK", "500000"),
    "token_info:NET": tokenInfo(NET, "NET", "40000"),
  };
  const t = solanaCycleSetup({ usdc: 200, sol: 0.2 });
  process.env.TRADING_NANSEN = "true";
  setSmartMoneyForTest(DEFAULT_SMART_MONEY); // the tracked traders and netflow
  process.env.TRADING_DATA_DAILY_USD = "0.5"; // this test covers the budget floors (the default is 2 since 2026-12-27)
  const asked: any[] = [];
  setSelectDepsForTest({
    research: async (list) => ({
      bought: list.map(({ key, target }) => {
        asked.push({ key, target });
        const json = key === "trending" ? solTrending : answers[key] ?? (key.startsWith("nansen_") ? { data: [{ address: "x", net_volume_usd: 1000 }] } : { data: { attributes: { symbol: "MOR" } } });
        return { key, json, body: JSON.stringify(json), record: { host: target.host, request: target.request, verdict: "as_described", verdict_reason: "ok", quoted_usd: target.priceUsd, amount_usd: target.priceUsd, tx: "solTx", network: SOLANA_MAINNET, http_status: 200, checks: [] } as any };
      }),
      spentUsd: list.reduce((a, x) => a + x.target.priceUsd, 0),
      pendingUsd: 0,
      skipped: [],
    }),
  });
  try {
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.match(r.notes[0], /CoinGecko purchases: 判定の根拠：許可リスト/);
    const sm = r.smartMoney!;
    assert.deepEqual(sm.tracked, { date: r.day, counts: { "30d": 2, "90d": 2, both: 1 }, wallets: 1, fresh: true });
    assert.deepEqual(sm.trackedBuys.map((b) => b.token), [TRK]);
    assert.deepEqual(sm.netflow.map((x) => x.token), [NET], "MOR is already a trending candidate");
    assert.deepEqual(sm.added.map((a) => [a.symbol, a.source, a.result.split(":")[0]]), [["TRK", "tracked", "candidate"], ["NET", "netflow", "filtered out"]]);
    assert.deepEqual(r.candidates.map((c) => [c.symbol, c.source]), [["MOR", "trending"], ["TRK", "tracked"]]);
    // Nansen: paid on Solana from 7PVT…, X-Payer-Address set, POST.
    const nansen = asked.filter((x) => x.target.host === "api.nansen.ai");
    assert.ok(nansen.length >= 5);
    for (const x of nansen) {
      assert.equal(x.target.network, SOLANA_MAINNET);
      assert.equal(x.target.request.method, "POST");
      assert.equal(x.target.request.headers["X-Payer-Address"], W);
      assert.equal(x.target.reason.probeVerdict, "判定の根拠：許可リスト");
    }
    assert.deepEqual(JSON.parse(JSON.stringify(nansen.find((x) => x.key === "nansen_pnl_leaderboard_30d").target.request.body)), { chains: ["solana"], timeframe: 30, filters: { n_trades: { min: 10 } }, pagination: { page: 1, per_page: 20 }, order_by: [{ field: "realized_pnl_usd", direction: "DESC" }] });
    // Claude sees Nansen beside CoinGecko, with the tracked trader's buy and record.
    const prompt = t.prompts[0];
    assert.match(prompt, /nansen_tracked_buys:TRK/);
    assert.match(prompt, /`nansen\.tracked_buys\.TRK\.wallets\.0\.30d\.realized_pnl_usd` = 9000\n/);
    assert.match(prompt, /nansen_who_bought_sold:MOR/);
    assert.match(prompt, /TRK — token TrackedMint1+ \(bought by tracked traders \(Nansen\)/);
    // Data per seller; the day's budget kept for CoinGecko stopped the lowest-priority Nansen buys.
    assert.ok(r.research.bySellerUsd!.CoinGecko > 0);
    assert.ok(r.research.bySellerUsd!.Nansen > 0.2);
    assert.ok(sm.notes.some((n) => /flow_intelligence not bought: .* kept \(CoinGecko first\)/.test(n)));
    // The next cycle the same day reuses the tracking list.
    const again = (await selectCycle({ chain: "solana" }))!;
    assert.equal(asked.filter((x) => x.key.startsWith("nansen_pnl_leaderboard")).length, 2, "leaderboards bought once a day");
    assert.equal(again.smartMoney!.tracked!.wallets, 1);
  } finally {
    process.env.TRADING_NANSEN = "false";
    setSmartMoneyForTest(null);
    t.restore();
  }
});
