/** Trusted sellers (config/trusted-sellers.json) and Nansen over x402: no Seller Probe for the listed ones, no API key ever, the per-call caps, the tracking list. */
process.env.TRADING_NANSEN = "false";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buyTarget, preflight, rebuildRequest, requestInit, PREFLIGHT_RETRY } from "../spbuy/buy";
import { selectTargets } from "../spbuy/select";
import { coingeckoTrusted, trendingTarget } from "../trading/trending";
import { maxTrustedPerCallUsd, setTrustedForTest, trustedSeller, trustedSellers, TRUSTED_REASON } from "../trading/trusted";
import { nansenBodies, nansenTarget, netflowPicks, trackedBuys, trackedFrom, trackedSeen, DEFAULT_SMART_MONEY, NANSEN_PATH } from "../trading/nansen";
import { usable } from "../trading/research";

PREFLIGHT_RETRY.waitMs = 0;
const W = "0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8";
const SOL_W = "7PVToVBASYgo7c7BfqdditPgud1xnDrSpCgCBaQyL6tY";

/** A 402 like Nansen's: Base and Solana USDC legs at `atomic` (6 decimals). */
const nansen402 = (atomic: string) => {
  const doc = {
    x402Version: 2,
    error: "Payment required",
    resource: { url: "https://api.nansen.ai/api/v1/smart-money/netflow", description: "netflow", mimeType: "application/json" },
    accepts: [
      { scheme: "exact", network: "eip155:8453", amount: atomic, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x93053f1e00000000000000000000000000000000", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
      { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: atomic, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "J7ZvJEspvw1111111111111111111111111111111111", maxTimeoutSeconds: 300, extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } },
    ],
  };
  return new Response(JSON.stringify({ error: "Payment required" }), { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") } });
};

test("the allowlist is read from config/trusted-sellers.json: CoinGecko and Nansen, each with its per-call cap", () => {
  setTrustedForTest(null);
  const list = trustedSellers();
  assert.deepEqual(list.map((s) => [s.name, s.host, s.maxUsdPerCall]), [
    ["CoinGecko", "pro-api.coingecko.com", 0.01],
    ["Nansen", "api.nansen.ai", 0.05],
    ["EDINET402", "osd.x402jp.com", 0.01],
  ]);
  assert.equal(trustedSeller("osd.x402jp.com")!.own, true, "our own seller: its payee is our own address");
  assert.equal(trustedSeller("api.exa.ai"), null, "everyone else is not on it");
  assert.equal(maxTrustedPerCallUsd(), 0.05);
});

test("a trusted seller is bought without Seller Probe; the record says why; taken off the list, Seller Probe decides again", () => {
  setTrustedForTest(null);
  const cg = coingeckoTrusted()!;
  assert.equal(cg.reason.probeVerdict, TRUSTED_REASON);
  assert.equal(cg.reason.listed, "config/trusted-sellers.json");
  assert.equal(cg.maxPriceUsd, 0.01);
  assert.ok(trendingTarget(cg, "solana").request.url.startsWith("https://pro-api.coingecko.com/api/v3/x402/onchain/networks/solana/trending_pools?"));
  setTrustedForTest([]);
  assert.equal(coingeckoTrusted(), null, "off the list: no CoinGecko target without Seller Probe");
  setTrustedForTest(null);
  // A seller not on the list still needs Seller Probe's "as described".
  const item = (v1: string) => ({ id: "exa", operator: "Exa", operator_key: "exa", host: "api.exa.ai", url: "https://api.exa.ai/search", category: "search", reasons: { listed_in: ["known_company"] }, last: { ts: new Date().toISOString(), date: "x", category: "C3", v1_category: v1, network: "eip155:8453", amount: "7000", request: { method: "POST", url: "https://api.exa.ai/search", body: { query: "q" }, values: [] } } });
  assert.equal(selectTargets([item("not_as_described")] as any, new Map(), { today: new Date() }).targets.length, 0, "stopped by the verdict");
  assert.equal(selectTargets([item("as_described")] as any, new Map(), { today: new Date() }).targets.length, 1);
});

test("Nansen requests: POST JSON with X-Payer-Address and no API key header, even when a key is in the environment", async () => {
  setTrustedForTest(null);
  process.env.NANSEN_API_KEY = "must-never-be-sent";
  const seen: Array<{ url: string; init: any }> = [];
  const f = (async (url: string, init: any) => {
    seen.push({ url: String(url), init });
    return nansen402("50000");
  }) as unknown as typeof fetch;
  try {
    const t = nansenTarget("netflow", nansenBodies.netflow("base", 10), { network: "eip155:8453", payer: W })!;
    assert.equal(t.reason.probeVerdict, TRUSTED_REASON);
    const req = rebuildRequest(t);
    const r = await buyTarget(t, req, { client: null, fetchImpl: f, dryRun: true, path: "trending-select", findSettlement: async () => null });
    assert.equal(r.record.verdict, "not_bought");
    assert.equal(r.quotedUsd, 0.05);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://api.nansen.ai" + NANSEN_PATH.netflow);
    assert.equal(seen[0].init.method, "POST");
    assert.deepEqual(JSON.parse(seen[0].init.body), { chains: ["base"], pagination: { page: 1, per_page: 10 }, order_by: [{ field: "net_flow_24h_usd", direction: "DESC" }] });
    const headers = Object.fromEntries(Object.entries(seen[0].init.headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.deepEqual(Object.keys(headers).sort(), ["content-type", "x-payer-address"]);
    assert.equal(headers["x-payer-address"], W);
    assert.doesNotMatch(JSON.stringify(seen[0].init), /must-never-be-sent|apikey|api-key|authorization/i);
    // Whatever a request says, only X-Payer-Address is sent besides Content-Type.
    const sneaky = requestInit({ ...req, headers: { "X-Payer-Address": W, apiKey: "k", Authorization: "Bearer k", "x-api-key": "k" } });
    assert.deepEqual(Object.keys(sneaky.headers as object).sort(), ["Content-Type", "X-Payer-Address"]);
    // Paid on Solana from 7PVT…: the Solana leg is chosen, X-Payer-Address is the Solana wallet.
    const s = nansenTarget("who_bought_sold", nansenBodies.whoBoughtSold("solana", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", 10), { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payer: SOL_W })!;
    const pf = await preflight(rebuildRequest(s), s, (async () => nansen402("10000")) as unknown as typeof fetch);
    assert.equal(pf.ok && pf.network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    assert.equal(rebuildRequest(s).headers!["X-Payer-Address"], SOL_W);
  } finally {
    delete process.env.NANSEN_API_KEY;
  }
});

test("a trusted seller's 402 above its per-call cap is not paid", async () => {
  setTrustedForTest(null);
  const t = nansenTarget("dex_trades", nansenBodies.dexTrades("base", [W], 100), { network: "eip155:8453", payer: W })!;
  const over = await preflight(rebuildRequest(t), t, (async () => nansen402("60000")) as unknown as typeof fetch);
  assert.equal(over.ok, false);
  if (!over.ok) assert.match(over.reason, /提示額 \$0\.06 が上限 \$0\.05 を超える/);
  const cg = trendingTarget(coingeckoTrusted()!, "base");
  const cgOver = await preflight(rebuildRequest(cg), cg, (async () => nansen402("20000")) as unknown as typeof fetch);
  assert.equal(cgOver.ok, false, "CoinGecko's cap is $0.01");
});

test("usable: a trusted seller's delivered JSON is used even when a content check fails; anyone else's is not", () => {
  setTrustedForTest(null);
  const rec = (host: string, verdict: string) => ({ record: { host, verdict, http_status: 200 } as any, json: { data: [] } });
  assert.equal(usable(rec("api.nansen.ai", "not_as_described")), true);
  assert.equal(usable(rec("api.exa.ai", "not_as_described")), false);
  assert.equal(usable(rec("api.exa.ai", "as_described")), true);
  assert.equal(usable({ ...rec("api.nansen.ai", "not_settled"), json: undefined }), false);
});

const lb = (rows: Array<[string, number, number, number | null]>) => ({ data: rows.map(([address, realized, n_trades, win_rate]) => ({ address, address_label: `L${address}`, realized_pnl_usd: realized, total_pnl_usd: realized, n_trades, win_rate })) });

test("the tracking list: wallets in the top N of both the 30- and 90-day spot boards, after the trade-count floor", () => {
  const c = { ...DEFAULT_SMART_MONEY.trackedTraders, top: 3, minTrades: 10 };
  const t = trackedFrom(
    {
      "30": lb([["0xA", 900, 40, 0.6], ["0xB", 800, 12, 0.5], ["0xC", 700, 30, 0.7], ["0xE", 600, 30, 0.7]]),
      "90": lb([["0xa", 5000, 100, 0.55], ["0xB", 4000, 5, 0.9], ["0xD", 3000, 50, 0.6]]),
    },
    c,
    "base",
    "2026-12-16"
  );
  assert.deepEqual(t.wallets.map((w) => w.address), ["0xa"], "B has too few trades on the 90-day board; C and D are on one board only; E is not in the top 3");
  assert.deepEqual(t.counts, { "30d": 3, "90d": 2, both: 1 });
  assert.deepEqual(t.wallets[0].stats["30d"], { realized_pnl_usd: 900, total_pnl_usd: 900, win_rate: 0.6, n_trades: 40 });
  assert.equal(t.wallets[0].stats["90d"].realized_pnl_usd, 5000);
  const strict = trackedFrom({ "30": lb([["0xA", 900, 40, 0.4]]), "90": lb([["0xA", 900, 40, 0.4]]) }, { ...c, minWinRate: 0.5 }, "base", "d");
  assert.equal(strict.wallets.length, 0, "the win-rate floor applies when set");
});

test("the tracked wallets' buys since the last cycle, grouped by token; quote tokens and small trades left out", () => {
  const tracked = trackedFrom({ "30": lb([["0xa", 1, 20, 0.5]]), "90": lb([["0xa", 1, 20, 0.5]]) }, DEFAULT_SMART_MONEY.trackedTraders, "base", "d");
  const since = Date.parse("2026-12-16T00:00:00Z");
  const trade = (o: Record<string, unknown>) => ({ chain: "base", trader_address: "0xA", trader_address_label: "Fund", token_bought_address: "0xTOKEN", token_bought_symbol: "TOK", block_timestamp: "2026-12-16T02:00:00", trade_value_usd: 5000, transaction_hash: "0x1", ...o });
  const json = { data: [trade({}), trade({ block_timestamp: "2026-12-15T23:00:00", transaction_hash: "0xold" }), trade({ token_bought_address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }), trade({ trade_value_usd: 50 }), trade({ trader_address: "0xOther" }), trade({ trade_value_usd: 2000, transaction_hash: "0x2" })] };
  const buys = trackedBuys(json, tracked, since, { quotes: new Set(["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"]), minTradeUsd: 1000, norm: (a) => a.toLowerCase() });
  assert.equal(buys.length, 1);
  assert.equal(buys[0].token, "0xtoken");
  assert.equal(buys[0].totalUsd, 7000);
  assert.deepEqual(buys[0].buys.map((b) => b.tx), ["0x1", "0x2"]);
  assert.equal(trackedSeen(json, tracked), true);
  assert.equal(trackedSeen({ data: [trade({ trader_address: "0xOther" })] }, tracked), false);
});

test("netflow: the largest 24h inflows at or above the floor, outside the candidates", () => {
  const json = { data: [{ token_address: "A", token_symbol: "A", net_flow_24h_usd: 90000 }, { token_address: "B", token_symbol: "B", net_flow_24h_usd: 200000 }, { token_address: "C", net_flow_24h_usd: 1000 }, { token_address: "D", net_flow_24h_usd: 50000 }] };
  const p = netflowPicks(json, { minUsd: 25000, max: 2, exclude: new Set(["B"]), quotes: new Set(), norm: (a) => a });
  assert.deepEqual(p.map((x) => x.token), ["A", "D"]);
});

test("a Nansen figure above the token's market cap is implausible; none, or no cap, is not", async () => {
  const { implausibleNansen } = await import("../trading/nansen");
  const rows = { data: [{ address_label: "Smart Trader", bought_volume_usd: 1200, sold_volume_usd: "300" }, { address_label: "Fund", bought_volume_usd: "9000000", net_volume_usd: -2 }] };
  // A day's gross volume may be up to 10 times the market cap; a net figure may not pass it.
  assert.equal(implausibleNansen(rows, 5_000_000), null, "1.8 times the cap, gross");
  assert.equal(implausibleNansen(rows, 900_000), null, "10 times exactly");
  assert.deepEqual(implausibleNansen(rows, 899_999), { field: "data.1.bought_volume_usd", valueUsd: 9_000_000, capUsd: 899_999, times: 10 });
  for (const k of ["bought_volume_usd", "sold_volume_usd", "trade_volume_usd"]) assert.equal(implausibleNansen({ data: [{ [k]: 49e6 }] }, 5e6), null, k);
  assert.deepEqual(implausibleNansen({ data: [{ bought_volume_usd: 1, net_volume_usd: -5_000_001 }] }, 5e6), { field: "data.0.net_volume_usd", valueUsd: -5_000_001, capUsd: 5e6 });
  assert.equal(implausibleNansen(rows, null), null, "no market cap or FDV: nothing to compare with");
  assert.deepEqual(implausibleNansen({ data: { top_pnl_net_flow_usd: -7e6 } }, 5e6), { field: "data.top_pnl_net_flow_usd", valueUsd: -7e6, capUsd: 5e6 }, "a net selling figure counts by its size");
  assert.equal(implausibleNansen({ data: [{ top_pnl_wallet_count: 9e9 }] }, 5e6), null, "only USD figures");
});
