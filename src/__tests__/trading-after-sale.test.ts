/** 2026-12-31: a live sale starts the next selection at once, instead of up to three hours later. */
process.env.TRADING_DRY_RUN = "false";
process.env.TRADING_SOL_DRY_RUN = "false";
process.env.TRADING_CHAINS = "base,solana";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

import { resetSalesForTest, selectDue, setSelectDepsForTest, tick, type SelectRun } from "../trading/select";
import { rankCandidates } from "../trading/rank";
import type { Candidate } from "../trading/pick";
import type { ChainOps } from "../trading/chains";
import * as state from "../trading/state";

const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = Date.parse("2026-12-31T04:00:00Z");

test("due every 3 hours; at once after a sale on the chain; 90 minutes after the other chain's look", () => {
  const every = 3 * H;
  const due = (id: "base" | "solana", nowMs: number, last: Record<string, string>, sales: Array<{ at: string; chain: "base" | "solana"; symbol: string }>) => selectDue({ id, nowMs, everyMs: every, last, sales });
  const last = { base: iso(NOW), solana: iso(NOW - H) };
  assert.equal(due("base", NOW + H, last, []).due, false);
  assert.deepEqual(due("base", NOW + every, last, []), { due: true, early: null });
  // A sale before the last look starts nothing.
  assert.equal(due("base", NOW + H, last, [{ at: iso(NOW - 60_000), chain: "base", symbol: "VVV" }]).due, false);
  const sale = [{ at: iso(NOW + 240_000), chain: "base" as const, symbol: "VVV" }];
  assert.match(due("base", NOW + 240_000, last, sale).early ?? "", /VVV was sold at/);
  const looked = { ...last, base: iso(NOW + 240_000) };
  assert.equal(due("base", NOW + 300_000, looked, sale).due, false, "one sale starts one cycle");
  assert.equal(due("solana", NOW + 300_000, looked, sale).due, false);
  assert.equal(due("solana", NOW + 240_000 + 1.5 * H, { ...looked, solana: iso(NOW) }, sale).due, true);
});

/** Both chains with a wallet that holds nothing to spend: a cycle is recorded and buys no data. */
const setup = (value: number) =>
  setSelectDepsForTest({
    market: () => ({ open: true, reason: "open", nyDate: "2026-12-30" }),
    morphoAssets: async () => null,
    morphoAfterSelect: async () => null,
    chain: (id) =>
      ({
        id, label: id, usdc: "usdc", prefix: id === "solana" ? "trading:sol" : "trading", norm: (a: string) => a, venues: ["uniswap"], reserveUsdc: 5,
        wallet: () => ({ id: "w", address: "a" }), usdcBalance: async () => 5, nativeBalance: async () => 1, tokenBalance: async () => null,
        quoteBack: async () => ({ valueUsd: value, venue: "uniswap", error: null }),
        swap: async () => ({ side: "sell", usd: value, dryRun: false, circle: { txHash: "0x1" }, receipt: { ok: true, amountOut: String(value * 1e6) } }),
        gasUsd: async () => 0,
      }) as unknown as ChainOps,
  });
const put = (openedAt: number) => state.hashSet("trading:sol:positions:live", "T", { chain: "solana", token: "T", symbol: "RAY", decimals: 6, pool: "", source: "trending", venue: "uniswap", dryRun: false, amount: "1", costUsd: 10, gasUsd: 0, openedAt: iso(openedAt), runId: "r", last: null });
const cycles = async () => (await state.listRange<SelectRun>("select_runs")).map((r) => [r.chain ?? "base", /started early/.test(r.notes[0] ?? "")]);

beforeEach(() => {
  state.resetMemoryState();
  resetSalesForTest();
});

test("a stop loss starts the sold chain's cycle in the same tick, once; no sale, no cycle", async () => {
  const now = Date.now();
  for (const k of ["trading:select:last", "trading:sol:select:last"]) await state.setString(k, iso(now - H));
  setup(10);
  await put(now - H);
  await tick(now);
  assert.deepEqual(await cycles(), []);
  setup(9);   // −10%
  await tick(now + 300_000);
  assert.deepEqual(await cycles(), [["solana", true]]);
  await tick(now + 360_000);
  assert.equal((await cycles()).length, 1);
  await tick(now + 300_000 + 1.5 * H);
  assert.deepEqual((await cycles())[0], ["base", true], "the other chain looks 90 minutes later");
  assert.equal((await cycles()).length, 2);
});

test("a sale before a restart is read from the records", async () => {
  const now = Date.now();
  for (const k of ["trading:select:last", "trading:sol:select:last"]) await state.setString(k, iso(now - H));
  await state.publish("exit_runs", { kind: "exit", chain: "solana", at: iso(now - 0.75 * H), dryRun: false, realizedUsd: -0.3, token: "T", symbol: "RAY", position: {} });
  await state.publish("exit_runs", { kind: "exit", at: iso(now - 0.5 * H), dryRun: false, realizedUsd: null, token: "F", symbol: "FAILED", position: {} });
  await state.publish("exit_runs", { kind: "exit", at: iso(now - 0.4 * H), dryRun: true, realizedUsd: 1, token: "P", symbol: "PAPER", position: {} });
  setup(10);
  await tick(now);
  assert.deepEqual(await cycles(), [["solana", true]]);
});

test("what was just sold is left out, a stock on either chain", () => {
  const c = (address: string, symbol: string, source = "trending") => ({ source, pool: { base: { address, symbol }, volume24hUsd: 1e6, reserveUsd: 1e6, priceChangePct: {} } }) as unknown as Candidate;
  const { chosen, ranking } = rankCandidates([c("A", "VVV"), c("B", "SPCXc", "stocks"), c("C", "GEN")], { max: 5, chain: "base", held: [], sold: [{ token: "a", symbol: "VVV" }, { token: "Xs", symbol: "SPCXx", stock: true }], isStock: (x) => x.source === "stocks" });
  assert.deepEqual(chosen.map((x) => x.pool.base.symbol), ["GEN"]);
  assert.deepEqual(ranking.held.map((r) => r.why), ["just sold", "just sold"]);
});
