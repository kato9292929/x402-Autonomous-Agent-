/** 2026-12-24: at most TRADING_CLAUDE_MAX_CANDIDATES go to Claude, chosen in code; Nansen and EDINET402 bought only for them. */
process.env.TRADING_TRENDING = "false";
process.env.TRADING_CITE_NONPRICE = "false";
delete process.env.TRADING_NANSEN; // Nansen per candidate on (config/smart-money.json)
import { test } from "node:test";
import assert from "node:assert/strict";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
process.env.CIRCLE_EVM_WALLET_ID = "w-1";
process.env.CIRCLE_EVM_WALLET_ADDRESS = "0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8";
process.env.CIRCLE_API_KEY = "test";
process.env.CIRCLE_ENTITY_SECRET = "00".repeat(32);

import { rankCandidates, assetKey } from "../trading/rank";
import { perfSelect, selectCycle, setSelectDepsForTest } from "../trading/select";
import { setTradingDepsForTest } from "../trading/agent";
import { MAJOR_TOKENS, USDC, WETH, settings } from "../trading/config";
import { buildLog, dayPage } from "../store/decision-log";
import { buildPerformance } from "../store/performance";
import type { Candidate } from "../trading/pick";
import type { ChainOps } from "../trading/chains";
import * as state from "../trading/state";
import { claimFrom } from "./cite-helper";

const cand = (symbol: string, source: Candidate["source"], vol: number | null, liq: number | null, loss = 0.2): Candidate =>
  ({ pool: { base: { address: `0x${symbol.toLowerCase().padEnd(40, "0")}`, symbol }, volume24hUsd: vol, reserveUsd: liq }, sell: { lossPct: loss }, info: null, source }) as unknown as Candidate;
const isStock = (c: Candidate) => c.source === "stocks";

test("the limit: at most 5, by 24h volume ÷ liquidity, a tie to the smaller round-trip loss, the best of each source first", () => {
  assert.equal(settings({}).claudeMaxCandidates, 5);
  assert.equal(settings({ TRADING_CLAUDE_MAX_CANDIDATES: "3" }).claudeMaxCandidates, 3);
  const cands = [
    cand("AAPLc", "stocks", 4e6, 1e6), // 4
    cand("MSFTc", "stocks", 3.5e6, 1e6), // 3.5
    cand("TSLAc", "stocks", 3e6, 1e6), // 3
    cand("GOOGLc", "stocks", 2.5e6, 1e6), // 2.5
    cand("METAc", "stocks", 2.4e6, 1e6), // 2.4
    cand("AMZNc", "stocks", 2.2e6, 1e6), // 2.2
    cand("O", "trending", 1e6, 1e6, 0.5), // 1, loss 0.5
    cand("GEN", "trending", 1e6, 1e6, 0.3), // 1, loss 0.3: ahead of O
    cand("cbBTC", "major", 0.5e6, 1e6), // 0.5
    cand("NOVOL", "trending", null, 1e6), // no volume: last
  ];
  const { chosen, ranking } = rankCandidates(cands, { max: 5, chain: "base", held: [], isStock });
  assert.equal(chosen.length, 5, "no more than the limit reaches Claude");
  assert.deepEqual(ranking.given.map((r) => [r.rank, r.symbol, r.why]), [
    [1, "AAPLc", "best of its source"],
    [2, "MSFTc", "by rank"],
    [3, "TSLAc", "by rank"],
    [7, "GEN", "best of its source"],
    [9, "cbBTC", "best of its source"],
  ]);
  assert.deepEqual(ranking.cut.map((r) => [r.rank, r.symbol]), [[4, "GOOGLc"], [5, "METAc"], [6, "AMZNc"], [8, "O"], [10, "NOVOL"]]);
  assert.equal(ranking.cut[0].turnover, 2.5);
  assert.match(ranking.cut[0].why, /over the limit of 5/);
  assert.equal(ranking.passed, 10);
  // Fewer places than sources: the best-ranked sources keep theirs.
  assert.deepEqual(rankCandidates(cands, { max: 2, chain: "base", held: [], isStock }).ranking.given.map((r) => r.symbol), ["AAPLc", "GEN"]);
});

test("the limit: a candidate the same as a held position is left out — the same token, or the same stock on the other chain", () => {
  assert.equal(assetKey("NVDAc", true), "NVDA");
  assert.equal(assetKey("NVDAx", true), "NVDA");
  const cands = [cand("NVDAc", "stocks", 5e6, 1e6), cand("AAPLc", "stocks", 1e6, 1e6), cand("VVV", "trending", 2e6, 1e6)];
  const { chosen, ranking } = rankCandidates(cands, { max: 5, chain: "base", held: [{ token: "XsNVDA", symbol: "NVDAx", stock: true }, { token: cands[2].pool.base.address, symbol: "VVV" }], isStock });
  assert.deepEqual(chosen.map((c) => c.pool.base.symbol), ["AAPLc"]);
  assert.deepEqual(ranking.held.map((r) => [r.symbol, r.why]), [["NVDAc", "same as held NVDAx"], ["VVV", "already held"]]);
});

/* ── a cycle: Nansen and EDINET402 only for the candidates given ──────── */

const CBBTC = MAJOR_TOKENS.base.find((t) => t.symbol === "cbBTC")!.address;
const AAPL = "0xb200000000000000000000c2e324d24d7eecd1fb";
const MSFT = "0xb200000000000000000000ab99cfa739e253872b";
const usdcL = USDC.toLowerCase();
const info = (token: string, sym: string, vol: string) => ({
  data: { id: `base_${token}`, type: "token", attributes: { address: token, symbol: sym, name: sym, decimals: 18, price_usd: "100" } },
  included: [{ id: `base_pool${sym}`, type: "pool", attributes: { address: `0xpool${sym}`, name: `${sym} / USDC`, pool_created_at: "2025-01-01T00:00:00Z", reserve_in_usd: "5000000", volume_usd: { h24: vol }, base_token_price_usd: "100", price_change_percentage: { h1: "0.4", h24: "2.1" } }, relationships: { base_token: { data: { id: `base_${token}`, type: "token" } }, quote_token: { data: { id: `base_${usdcL}`, type: "token" } }, dex: { data: { id: "uniswap-v3-base", type: "dex" } } } }],
});

test("a cycle with more candidates than the limit: Claude sees the limit, each source keeps one, Nansen and EDINET402 are bought for those only, the log shows who was left out", async () => {
  state.resetMemoryState();
  process.env.ANTHROPIC_API_KEY = "test";
  process.env.TRADING_CLAUDE_MAX_CANDIDATES = "2";
  setTradingDepsForTest({ loadSources: async () => ({ items: [], generatedAt: null, catalog: new Map() }) as any });
  const bought: string[] = [];
  const prompts: string[] = [];
  const chain: any = {
    id: "base", network: "base", label: "Base", usdc: USDC, quotes: new Set([usdcL, WETH.toLowerCase()]), norm: (a: string) => a.toLowerCase(), prefix: "trading", explorerTx: (t: string) => t,
    reserveUsdc: 10, reserveNative: null, wallet: () => ({ id: "w-1", address: "0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8" }), usdcBalance: async () => 100, nativeBalance: async () => null, tokenBalance: async () => null, x402Client: () => ({}), dataTarget: (t: any) => t,
    sellability: async (t: any, usd: number) => ({ token: t.address, symbol: t.symbol, ok: true, venue: "uniswap", testUsd: usd, tokenOut: "1", usdcBack: usd * 0.998, lossPct: 0.2, routing: { buy: "x", sell: "x" }, route: { buy: "v3", sell: "v3" }, transferFeeBps: null, reason: "ok", tried: [] }),
    quoteBack: async () => ({ valueUsd: null, venue: null, error: null }), swap: async () => "not in this test", gasUsd: async () => 0,
    isStock: (t: any) => [AAPL, MSFT].includes(String(t.address).toLowerCase()), stocksAllowed: true, stocks: async () => ({ tokens: [{ address: AAPL, symbol: "AAPLc" }, { address: MSFT, symbol: "MSFTc" }], note: null }), venues: ["uniswap"],
  };
  setSelectDepsForTest({
    chain: () => chain as ChainOps,
    x402Client: () => ({}) as any,
    market: () => ({ open: true, reason: "US market open", nyDate: "2026-12-24" }),
    edinetFree: async () => ({ status: 402, json: {} }),
    research: async (list) => ({
      bought: list.map(({ key, target }) => {
        bought.push(key);
        const json =
          key === "stocks"
            ? { data: { attributes: { token_prices: { [AAPL]: "250", [MSFT]: "480" }, h24_volume_usd: { [AAPL]: "3900000", [MSFT]: "2500000" }, total_reserve_in_usd: { [AAPL]: "800000", [MSFT]: "600000" }, h24_price_change_percentage: { [AAPL]: "1.2", [MSFT]: "-0.4" }, market_cap_usd: {} } } }
            : key === "major_prices"
              ? { data: { attributes: { market_cap_usd: { [CBBTC]: "5100000000", [WETH.toLowerCase()]: "420000000" } } } }
              : key === "token_info:cbBTC"
                ? info(CBBTC, "cbBTC", "9000000")
                : key === "token_info:WETH"
                  ? info(WETH.toLowerCase(), "WETH", "6000000")
                  : key === "nansen_flow_intelligence:cbBTC"
                    ? { data: [{ top_pnl_net_flow_usd: 6_000_000_000, top_pnl_wallet_count: 3 }] } // above cbBTC's $5.1B market cap
                  : key.startsWith("nansen_")
                    ? { data: [{ address: "0x1", address_label: "Smart Trader", bought_volume_usd: 1000, sold_volume_usd: 0, net_flow_usd: 1000 }] }
                    : key.startsWith("edinet_sec:")
                      ? { resolved: { ticker: "AAPL" }, company: { name: "Apple Inc." }, current_reports: [] }
                      : { data: [] };
        return { key, json, body: JSON.stringify(json), record: { host: target.host, request: target.request, verdict: "as_described", verdict_reason: "ok", quoted_usd: target.priceUsd ?? 0.005, amount_usd: target.priceUsd ?? 0.005, tx: "0xpaid", network: target.network, http_status: 200, checks: [] } as any };
      }),
      spentUsd: 0.005 * list.length,
      pendingUsd: 0,
      skipped: [],
    }),
    claude: () => ({ beta: { messages: { parse: async (p: any) => { prompts.push(p.messages[0].content); const parsed = { action: "none", token: "", amount_usd: 0, claims: [claimFrom(p.messages[0].content, "AAPLc can be sold back", "aa.roundtrip.AAPLc.loss_pct")] }; return { model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 12000, output_tokens: 800 }, content: [], parsed_output: parsed }; } } } }) as any,
    morphoAssets: async () => null,
    morphoAfterSelect: async () => null,
  });
  try {
    const r = (await selectCycle({}))!;
    // AAPLc 3.9M/0.8M = 4.875 (1), MSFTc 2.5M/0.6M = 4.17 (2), cbBTC 9M/5M = 1.8 (3), WETH 6M/5M = 1.2 (4).
    assert.deepEqual(r.ranking!.given.map((x) => [x.rank, x.symbol, x.why]), [[1, "AAPLc", "best of its source"], [3, "cbBTC", "best of its source"]], "MSFTc ranks 2nd but the major tokens keep one place");
    assert.deepEqual(r.ranking!.cut.map((x) => [x.rank, x.symbol, x.turnover]), [[2, "MSFTc", 4.1667], [4, "WETH", 1.2]]);
    assert.deepEqual(r.candidates.map((c) => c.symbol), ["AAPLc", "cbBTC"]);
    assert.ok(!/MSFTc|WETH —/.test(prompts[0]), "Claude is not shown what was left out");
    const nansen = bought.filter((k) => /^nansen_(who_bought_sold|flow_intelligence):/.test(k));
    assert.ok(nansen.length > 0);
    assert.ok(nansen.every((k) => /:(AAPLc|cbBTC)$/.test(k)), `Nansen only for the given (${nansen.join(", ")})`);
    // A Nansen figure above the market cap is bought and kept, but not given to Claude.
    assert.ok(bought.includes("nansen_flow_intelligence:cbBTC"));
    const cb = r.candidates.find((c) => c.symbol === "cbBTC")!;
    assert.deepEqual(cb.nansenDropped, [{ key: "nansen_flow_intelligence:cbBTC", field: "data.0.top_pnl_net_flow_usd", valueUsd: 6e9, capUsd: 5.1e9 }]);
    assert.deepEqual(cb.nansen, ["nansen_who_bought_sold:cbBTC"]);
    assert.ok(!prompts[0].includes("nansen.flow_intelligence.cbBTC"), "Claude is not shown the implausible figure");
    assert.ok(prompts[0].includes("nansen.who_bought_sold.cbBTC"), "the plausible answer still is");
    assert.deepEqual(bought.filter((k) => k.startsWith("edinet_sec:")), ["edinet_sec:AAPLc"], "EDINET402 only for the given stock");
    assert.ok(bought.includes("token_info:WETH") && bought.includes("stocks"), "CoinGecko's data, which the ranking needs, is bought for all");
    assert.deepEqual({ calls: r.claude!.calls, inputTokens: r.claude!.inputTokens, outputTokens: r.claude!.outputTokens, costUsd: r.claude!.costUsd, retry: r.claude!.retry }, { calls: 1, inputTokens: 12000, outputTokens: 800, costUsd: 0.064, retry: null });
    assert.ok(r.claude!.linesShown! > 0 && r.claude!.fields);
    assert.equal(r.funnel!.passed, 4);
    assert.equal(r.funnel!.given, 2);
    // The public log: given and left out, with the values.
    // Built from the compact record (perfSelect), as in production.
    const log = buildLog({ selects: [{ ...r, ...perfSelect(r), dryRun: false } as any], exits: [], morpho: [] });
    assert.deepEqual(log[0].ranking!.cut.map((x) => [x.rank, x.symbol]), [[2, "MSFTc"], [4, "WETH"]]);
    const html = dayPage(log[0].day, log, [log[0].day]);
    assert.ok(html.includes("上限で外れた候補 2"));
    assert.ok(html.includes("出来高÷流動性 4.1667"));
    assert.ok(html.includes("入力 12,000 トークン"));
    assert.ok(html.includes("Nansen の値が時価総額に対して大きすぎるため Claude に渡さず：cbBTC（flow_intelligence の data.0.top_pnl_net_flow_usd $6.00B ＞ 時価総額 $5.10B）"), html.match(/Nansen の値[^<]*/)?.[0]);
    // The track record: Claude and the data per decision, by day and chain.
    const p = buildPerformance({ selects: [{ ...r, dryRun: false } as any], exits: [], positions: [], since: "2026-01-01T00:00:00Z" });
    assert.equal(p.perCycle.length, 1);
    assert.equal(p.perCycle[0].decisions, 1);
    assert.equal(p.perCycle[0].claudePerDecisionUsd, 0.064);
    assert.equal(p.perCycle[0].candidatesGiven, 2);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.TRADING_CLAUDE_MAX_CANDIDATES;
  }
});

test("a token already up 30% or more in 24h goes after the rest (the best of its source too), and still reaches Claude when nothing else does", () => {
  assert.equal(settings({}).surgeDeprioritizePct, 30);
  assert.equal(settings({ TRADING_SURGE_DEPRIORITIZE_PCT: "50" }).surgeDeprioritizePct, 50);
  const h = (c: Candidate, h24: number) => ((c.pool as any).priceChangePct = { h24 }, c);
  const cands = [
    h(cand("SOLC", "trending", 13e6, 1e6), 85.7), // highest turnover, but up 86%
    h(cand("GTR", "trending", 0.32e6, 1e6), 73.9),
    h(cand("ZEC", "trending", 2.4e6, 1e6), 12),
    h(cand("PYTH", "major", 0.33e6, 1e6), 1),
    h(cand("JUP", "major", 0.27e6, 1e6), -2),
    h(cand("RAY", "major", 0.06e6, 1e6), 0.5),
  ];
  const { ranking } = rankCandidates(cands, { max: 5, chain: "solana", held: [], isStock, surgePct: 30 });
  assert.deepEqual(ranking.given.map((r) => [r.rank, r.symbol]), [[1, "ZEC"], [2, "PYTH"], [3, "JUP"], [4, "RAY"], [5, "SOLC"]], "ZEC is trending's best below +30%");
  assert.deepEqual(ranking.cut.map((r) => [r.rank, r.symbol, r.surged]), [[6, "GTR", true]]);
  assert.match(ranking.cut[0].why, /^24h \+73\.9%: moved back, over the limit of 5$/);
  assert.equal(ranking.given[4].surged, true);
  // Only surged candidates: they still go to Claude.
  const only = rankCandidates([cands[0], cands[1]], { max: 5, chain: "solana", held: [], isStock, surgePct: 30 });
  assert.deepEqual(only.chosen.map((c) => c.pool.base.symbol), ["SOLC", "GTR"]);
  assert.match(only.ranking.given[0].why, /^best of its source \(24h \+85\.7%: moved back, nothing else from this source\)$/);
  const log = buildLog({ selects: [{ id: "s", at: "2026-12-24T08:30:00.000Z", kind: "select", chain: "solana", dryRun: false, research: { bought: [] }, candidates: [], notes: [], sellability: [], decision: { action: "none", reason: "", llm: { model: "m" }, claims: [] }, ranking } as any], exits: [], morpho: [] });
  const html = dayPage(log[0].day, log, [log[0].day]);
  assert.ok(html.includes("24時間で+73.9%のため後ろに回した"));
});
