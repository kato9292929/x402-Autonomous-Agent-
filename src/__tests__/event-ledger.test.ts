/** Autonomous Trading P&L: trade (realized + unrealized) − data − gas − Claude, live and dry run apart. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLedger, claudeCostUsd } from "../store/event-ledger";
import type { EventRunRecord } from "../store/event-store";

const llm = (model: string, inT: number, outT: number) =>
  ({ modelRequested: "claude-opus-5-5", modelServed: model, fallback: model !== "claude-opus-5-5", effort: "high", stopReason: "end_turn", output: "{}", usage: { inputTokens: inT, outputTokens: outT }, error: null, inputChars: 1, inputSha256: "x" });

const run = (o: { id: string; at: string; dryRun?: boolean; data?: number; llmUsage?: [number, number]; swap?: Partial<NonNullable<EventRunRecord["swap"]>> | null; price?: number }): EventRunRecord =>
  ({
    id: o.id,
    at: o.at,
    day: o.at.slice(0, 10),
    dryRun: o.dryRun ?? false,
    trigger: { source: "alchemy", manual: false, pool: "0xpool", tx: "0x" + o.id, usd: 100000, direction: 1 },
    research: { considered: 4, bought: [], spentUsd: o.data ?? 0.019, pendingUsd: 0 },
    decision: { action: "buy", reason: "", sizeUsd: 1, market: { priceUsd: o.price ?? 3000 }, llm: o.llmUsage ? llm("claude-opus-5-5", ...o.llmUsage) : null },
    plan: null,
    swap: o.swap === null ? null : ({ dryRun: o.dryRun ?? false, error: undefined, ...o.swap } as NonNullable<EventRunRecord["swap"]>),
    notes: [],
    errors: [],
  }) as EventRunRecord;

const W = (eth: number) => BigInt(Math.round(eth * 1e18)).toString();
const U = (usd: number) => BigInt(Math.round(usd * 1e6)).toString();

test("Claude cost: tokens × the list price of the model that answered", () => {
  assert.equal(claudeCostUsd(llm("claude-opus-5-5", 10_000, 2_000)), (10_000 * 4 + 2_000 * 20) / 1e6);
  assert.equal(claudeCostUsd(llm("claude-opus-5", 10_000, 2_000)), (10_000 * 5 + 2_000 * 25) / 1e6);
  assert.equal(claudeCostUsd(llm("some-new-model", 1, 1)), null);
  assert.equal(claudeCostUsd(null), null);
});

test("live: buy then sell — realized on the sell, unrealized on what is left, net after all costs", () => {
  const runs = [
    // buy $3 → 0.001 WETH (fill $3000), gas 0.00001 ETH + approval 0.00002 ETH
    run({ id: "a", at: "2026-12-03T01:00:00Z", llmUsage: [10_000, 2_000], swap: { side: "buy", usd: 3, amountIn: U(3), approval: { needed: true, sent: true, gasEth: 0.00002 }, receipt: { ok: true, gasEth: 0.00001, amountIn: U(3), amountOut: W(0.001) }, fillPriceUsd: 3000 } }),
    // sell 0.0005 WETH for $1.60 (fill $3200)
    run({ id: "b", at: "2026-12-03T05:00:00Z", llmUsage: [10_000, 2_000], swap: { side: "sell", usd: 1.6, amountIn: W(0.0005), receipt: { ok: true, gasEth: 0.00001, amountIn: W(0.0005), amountOut: U(1.6) }, fillPriceUsd: 3200 } }),
    // a hold: data and Claude only
    run({ id: "c", at: "2026-12-03T06:00:00Z", llmUsage: [10_000, 2_000], swap: null }),
  ];
  const l = buildLedger(runs, 3100);
  const claude = 3 * ((10_000 * 4 + 2_000 * 20) / 1e6);
  assert.equal(l.live.runs, 3);
  assert.equal(l.live.swaps, 2);
  assert.equal(l.live.dataUsd, 0.057);
  assert.ok(Math.abs(l.live.claudeUsd - claude) < 1e-9);
  assert.ok(Math.abs(l.live.gasUsd - (0.00003 * 3000 + 0.00001 * 3200)) < 1e-9);
  assert.ok(Math.abs(l.live.realizedUsd - (1.6 - 1.5)) < 1e-9); // basis $3000/WETH × 0.0005
  assert.ok(Math.abs(l.live.wethHeld - 0.0005) < 1e-12);
  assert.ok(Math.abs(l.live.unrealizedUsd! - (0.0005 * 3100 - 1.5)) < 1e-9);
  assert.ok(Math.abs(l.live.netUsd! - (l.live.realizedUsd + l.live.unrealizedUsd! - l.live.dataUsd - l.live.gasUsd - l.live.claudeUsd)) < 1e-9);
  assert.equal(l.paper.runs, 0);
  const b = l.runs.find((r) => r.runId === "b")!;
  assert.ok(Math.abs(b.realizedUsd - 0.1) < 1e-9);
  assert.ok(b.costsUsd < 0);
});

test("dry runs are paper: fills from the quote, gas from the quote's estimate, kept apart from live", () => {
  const runs = [
    run({ id: "p", at: "2026-12-03T01:00:00Z", dryRun: true, llmUsage: [5_000, 1_000], swap: { side: "buy", usd: 2, amountIn: U(2), quote: { amountOut: W(0.0007), gasFeeUsd: 0.004 } } }),
    run({ id: "f", at: "2026-12-03T02:00:00Z", swap: { side: "buy", usd: 2, amountIn: U(2), error: "balance 0 of USDC is below 2000000" } }),
  ];
  const l = buildLedger(runs, 3000);
  assert.equal(l.paper.swaps, 1);
  assert.equal(l.paper.gasUsd, 0.004);
  assert.ok(Math.abs(l.paper.unrealizedUsd! - (0.0007 * 3000 - 2)) < 1e-9);
  assert.equal(l.live.swaps, 0, "a failed swap is not a fill");
  assert.equal(l.live.dataUsd, 0.019, "its data still costs");
  assert.equal(l.live.unrealizedUsd, 0);
  assert.equal(buildLedger(runs, null).paper.netUsd, null, "no price, no unrealized, no net");
});

test("a sell of WETH this side never bought is valued at the run's price: only the fill difference is P&L", () => {
  const l = buildLedger([run({ id: "s", at: "2026-12-03T01:00:00Z", dryRun: true, price: 1672, swap: { side: "sell", usd: 2, amountIn: W(0.0012), quote: { amountOut: U(2.004), gasFeeUsd: 0.003 } } })], 1665);
  assert.ok(Math.abs(l.paper.realizedUsd - (2.004 - 0.0012 * 1672)) < 1e-9);
  assert.equal(l.paper.wethHeld, 0);
});
