/**
 * The "Paid APIs" list: one row per endpoint paid in the window, only rows a
 * tx backs, ours marked apart from third parties.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPaidApis } from "../paid-apis";

const now = new Date("2026-11-28T03:00:00Z");
const base = { runs: [], probeRuns: [], sweeps: [], endpoints: [], probeNames: {}, probeHosts: {}, osdBase: "https://osd.x402jp.com", now };

const rec = (at: string, tx: string | null, extra: Record<string, unknown> = {}) => ({
  at, tx, url: "https://api.exa.ai/search", operator: "Exa — search", category: "search",
  description: "Web search. Returns links.", network: "eip155:8453", amount_usd: 0.007, quoted_usd: 0.007, price_usd: 0.007,
  request: { method: "POST" }, verdict: "as_described", ...extra,
});

test("one row per endpoint, days counted, latest tx kept, unpaid and old records dropped", () => {
  const spbuyRuns = [
    { records: [rec("2026-11-26T21:10:00Z", "0xaaa"), rec("2026-11-20T21:10:00Z", "0xold")] },
    { records: [rec("2026-11-27T21:10:00Z", "0xbbb"), rec("2026-11-27T21:10:00Z", null, { url: "https://unpaid.example/x" })] },
  ];
  const { apis } = buildPaidApis({ ...base, spbuyRuns } as never);
  assert.equal(apis.length, 1);
  const a = apis[0];
  assert.equal(a.operator, "Exa");
  assert.equal(a.method, "POST");
  assert.equal(a.chain, "base");
  assert.equal(a.paidCount, 2);
  assert.equal(a.spentUsd, 0.014);
  assert.equal(a.lastTx, "0xbbb");
  assert.equal(a.label, "Web search.");
  assert.equal(a.contentOk, true);
  assert.equal(a.ours, false);
});

test("our own hosts are marked ours and listed after third parties", () => {
  const spbuyRuns = [{ records: [rec("2026-11-27T21:10:00Z", "0xccc"), rec("2026-11-27T21:10:00Z", "5sol", { url: "https://jin.x402jp.com/api/jin/movers", operator: "JIN", network: "solana:mainnet" })] }];
  const { apis } = buildPaidApis({ ...base, spbuyRuns } as never);
  assert.deepEqual(apis.map((a) => [a.host, a.ours, a.chain]), [["api.exa.ai", false, "base"], ["jin.x402jp.com", true, "solana"]]);
});

test("trading research: Solana token addresses fold into one row per route, under the CoinGecko name", () => {
  const b = (path: string, key: string, tx: string) => ({ key, host: "pro-api.coingecko.com", path, method: "GET", verdict: "as_described", quotedUsd: 0.005, amountUsd: 0.005, tx, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
  const T = "/api/v3/x402/onchain/networks/solana/tokens/";
  const eventRuns = [
    { at: "2026-11-26T05:24:00Z", research: { bought: [b("/api/v3/x402/onchain/networks/solana/trending_pools", "trending", "s1"), b(T + "3yEaiiDXzAsvSkEpoksMH6UPMhoMym1bwDTfqyd4pump", "token_info:BEAT", "s2")] } },
    { at: "2026-11-27T05:24:00Z", research: { bought: [b("/api/v3/x402/onchain/networks/solana/trending_pools", "trending", "s3"), b(T + "pSo1f9nQXWgXibFtKf7NWYxb5enAM4qfP6UJSiXRQfL", "token_info:PSOL", "s4"), b("/api/v3/x402/onchain/simple/networks/solana/token_price/JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN,EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "token_price", "s5")] } },
  ];
  const { apis } = buildPaidApis({ ...base, spbuyRuns: [], eventRuns } as never);
  assert.deepEqual(apis.map((a) => [a.operator, a.path, a.paidCount, a.spentUsd, a.chain]), [
    ["CoinGecko", "/api/v3/x402/onchain/networks/solana/tokens/{address}", 2, 0.01, "solana"],
    ["CoinGecko", "/api/v3/x402/onchain/networks/solana/trending_pools", 2, 0.01, "solana"],
    ["CoinGecko", "/api/v3/x402/onchain/simple/networks/solana/token_price/{address}", 1, 0.005, "solana"],
  ]);
  assert.match(apis[0].label ?? "", /Autonomous Trading/);
});
