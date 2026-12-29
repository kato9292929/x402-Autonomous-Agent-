/** 2026-12-29: the profit lock — once up 10% in two quotes in a row, sold at +5% or below. */
process.env.TRADING_DRY_RUN = "false";
process.env.TRADING_SOL_DRY_RUN = "false";
import { test } from "node:test";
import assert from "node:assert/strict";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

import { settings } from "../trading/config";
import { exitReview, exitRule, lockAfter, positions, setSelectDepsForTest, type Position } from "../trading/select";
import type { ChainOps } from "../trading/chains";
import { shown, fieldsConfig } from "../trading/fields";
import { buildLog, dayPage } from "../store/decision-log";
import * as state from "../trading/state";

const cfg = settings({});
const T0 = Date.parse("2026-12-29T08:00:00Z");
const TOKEN = "0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf";
const pos = (o: Partial<Position> = {}): Position => ({ chain: "base", token: TOKEN, symbol: "VVV", decimals: 18, pool: "", source: "trending", venue: "uniswap", dryRun: false, amount: "1000", costUsd: 100, gasUsd: 0, openedAt: "2026-12-28T04:04:57.423Z", runId: "r", last: null, ...o });

/** Reviews at the given gains, 5 minutes apart (null: no quote); returns what was sold. */
async function reviews(chainId: "base" | "solana", gains: Array<number | null>, start = 0) {
  const sold: Array<{ reason: string; pnlPct: number | null; at: number }> = [];
  for (const [i, g] of gains.entries()) {
    setSelectDepsForTest({
      market: () => ({ open: true, reason: "US market open", nyDate: "2026-12-29" }),
      chain: (id) =>
        ({
          id, label: id, usdc: "usdc", prefix: id === "solana" ? "trading:sol" : "trading", norm: (a: string) => a, venues: ["uniswap"],
          wallet: () => (id === chainId ? { id: "w", address: "a" } : null),
          tokenBalance: async () => null,
          quoteBack: async () => (g === null ? { valueUsd: null, venue: null, error: "no route" } : { valueUsd: 100 + g, venue: "uniswap", error: null }),
          swap: async () => ({ side: "sell", usd: 100, dryRun: false, circle: { txHash: "0xsold" }, receipt: { ok: true, amountOut: String(Math.round((100 + (g ?? 0)) * 1e6)) } }),
          gasUsd: async () => 0,
        }) as unknown as ChainOps,
    });
    for (const x of await exitReview(T0 + (start + i) * 300_000)) sold.push({ reason: x.reason, pnlPct: x.pnlPct, at: start + i });
  }
  return sold;
}
const held = async (chain: "base" | "solana" = "base") => (await positions(false, chain))[0];
const put = async (p: Position, chain: "base" | "solana" = "base") => {
  state.resetMemoryState();
  await state.hashSet(`${chain === "solana" ? "trading:sol" : "trading"}:positions:live`, p.token, { ...p, chain });
};

test("defaults: trigger 10, floor 5; a variable wins", () => {
  assert.deepEqual([cfg.lockTriggerPct, cfg.lockFloorPct, cfg.takeProfitPct, cfg.stopLossPct], [10, 5, 20, 5]);
  const s = settings({ TRADING_LOCK_TRIGGER_PCT: "12", TRADING_LOCK_FLOOR_PCT: "6" });
  assert.deepEqual([s.lockTriggerPct, s.lockFloorPct], [12, 6]);
});

test("one quote at +10% does not set it; two in a row do", async () => {
  await put(pos());
  assert.deepEqual(await reviews("base", [15]), []);
  assert.equal((await held()).lockedAt ?? null, null);
  assert.deepEqual(await reviews("base", [9.99, 12], 1), []);
  assert.equal((await held()).lockedAt ?? null, null, "a quote below the trigger starts the count again");
  assert.deepEqual(await reviews("base", [10], 3), []);
  const p = await held();
  assert.equal(p.lockedAt, new Date(T0 + 3 * 300_000).toISOString());
  assert.equal(p.lockedPct, 10);
});

test("a review without a quote neither counts nor resets, and leaves the mark", async () => {
  await put(pos());
  await reviews("base", [12, null]);
  assert.equal((await held()).lockedAt ?? null, null, "one quote and one failure are not two quotes");
  await reviews("base", [12], 2);
  const at = (await held()).lockedAt;
  assert.ok(at);
  await reviews("base", [null], 3);
  assert.equal((await held()).lockedAt, at);
});

for (const chain of ["base", "solana"] as const)
  test(`${chain}: after the mark +5.1% is held and +5.0% is sold as profit_lock; the mark survives a fall and a restart`, async () => {
    await put(pos(), chain);
    assert.deepEqual(await reviews(chain, [15, 15, 8, 5.1]), []);
    const p = await held(chain);
    assert.ok(p.lockedAt, "kept in the stored position, which is all a restart reads");
    assert.deepEqual(JSON.parse(JSON.stringify(p)).lockedAt, p.lockedAt);
    assert.deepEqual(await reviews(chain, [5], 4), [{ reason: "profit_lock", pnlPct: 5, at: 4 }]);
    assert.equal(await held(chain), undefined);
  });

test("after the mark: a jump past the floor is still profit_lock, +20% is the take profit, 48 hours the expiry", async () => {
  await put(pos());
  assert.deepEqual(await reviews("base", [15, 15, -7]), [{ reason: "profit_lock", pnlPct: -7, at: 2 }]);
  await put(pos());
  assert.deepEqual(await reviews("base", [15, 15, 20]), [{ reason: "take_profit", pnlPct: 20, at: 2 }]);
  assert.equal(exitRule({ openedAt: "2026-12-27T08:00:00Z", lockedAt: "x" }, 8, cfg, T0), "expiry");
});

test("without the mark: +5% is held, −4.9% is held, −5% is the stop loss", async () => {
  await put(pos());
  assert.deepEqual(await reviews("base", [15, 5, -4.9]), []);
  assert.deepEqual(await reviews("base", [-5], 3), [{ reason: "stop_loss", pnlPct: -5, at: 3 }]);
});

test("a tokenized stock never gets it", async () => {
  const stock = { stock: true, lockStreak: 1 };
  assert.equal(lockAfter(stock, 15, cfg, T0).lockedAt ?? null, null);
  // While the US market is closed a stock above its take profit is held: no lock then either.
  assert.equal(exitRule({ openedAt: "2026-12-28T15:00:00Z", stock: true }, 4, cfg, T0, { open: false }), null);
});

test("shown to Claude, and its own reason in the decision log", () => {
  for (const id of ["profit_lock_trigger_pct", "profit_lock_floor_pct"]) assert.equal(shown(`aa.limits.exit_rules.${id}`, fieldsConfig()!), true);
  const x = { kind: "exit", id: "x", at: "2026-12-29T08:30:00.000Z", dryRun: false, token: TOKEN, symbol: "VVV", reason: "profit_lock", position: pos(), valueUsd: 105, pnlPct: 5, proceedsUsd: 15.75, realizedUsd: 0.75, gasUsd: 0, swap: { circle: { txHash: "0x1" } }, notes: [], errors: [] };
  const log = buildLog({ selects: [], exits: [x as any], morpho: [] });
  assert.equal(log[0].title, "Base 売却：VVV（利益確保） 損益 +$0.75");
  assert.ok(dayPage(log[0].day, log, [log[0].day]).includes("利益確保"));
});
