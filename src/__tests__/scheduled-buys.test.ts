/** 2026-12-28: the scheduled purchases are stopped; their record stays on show. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { scheduledBuysOn, scheduledBuysStopped, STOPPED_AT } from "../scheduled-buys";
import { buildPaidList, type PaidInput } from "../paid-apis";

test("stopped unless SCHEDULED_BUYS is exactly true", () => {
  assert.equal(scheduledBuysOn({}), false);
  assert.equal(scheduledBuysOn({ SCHEDULED_BUYS: "" }), false);
  assert.equal(scheduledBuysOn({ SCHEDULED_BUYS: "false" }), false);
  assert.equal(scheduledBuysOn({ SCHEDULED_BUYS: "true" }), true);
  assert.deepEqual(scheduledBuysStopped({}), { since: "2026-12-28", at: STOPPED_AT });
  assert.equal(scheduledBuysStopped({ SCHEDULED_BUYS: "true" }), null);
});

test("every paying job in the scheduler hangs on the switch", () => {
  const src = fs.readFileSync(path.join(process.cwd(), "src", "index.ts"), "utf8");
  assert.match(src, /if \(buysOn\) cron\.schedule\("0 21 \* \* \*"/, "the daily run");
  for (const flag of ["PROBE_ENABLED", "CATALYST_AUTOPILOT", "CATALYST_SWEEP_ENABLED", "EDINET_AUTOPILOT", "EDINET_SWEEP_ENABLED"]) {
    const gates = src.match(new RegExp(`if \\([^\\n]*process\\.env\\.${flag} === "true"[^\\n]*\\{`, "g")) ?? [];
    assert.ok(gates.length > 0, flag);
    for (const g of gates) assert.match(g, /buysOn && /, `${flag}: ${g}`);
  }
});

const input = (now: string): PaidInput =>
  ({
    runs: [{ timestamp: "2026-12-26T21:00:00.568Z", results: [{ endpoint: "https://jin.x402jp.com/api/jin/movers", product: "JIN Movers", txHash: "sig", costUsdc: 0.02, status: "success", settledNetwork: "solana" }] }],
    spbuyRuns: [], probeRuns: [], sweeps: [], endpoints: [], probeNames: {}, probeHosts: {}, osdBase: "https://osd.x402jp.com",
    now: new Date(now), days: 7,
    eventRuns: [{ at: "2027-01-19T00:00:00Z", research: { bought: [{ host: "api.nansen.ai", method: "POST", path: "/api/v1/tgm/flow-intelligence", key: "nansen_flow_intelligence:X", network: "eip155:8453", tx: "0x1", amountUsd: 0.01, verdict: "as_described" }] } }],
  }) as unknown as PaidInput;

test("weeks after the stop the scheduled rows are still listed, marked, and not counted as current spending", () => {
  const l = buildPaidList(input("2027-01-20T00:00:00Z"), STOPPED_AT);
  assert.deepEqual(l.apis.map((a) => [a.operator, !!a.stopped, a.spentUsd]), [["Nansen", false, 0.01], ["JIN Movers", true, 0.02]]);
  assert.deepEqual(l.totals, { thirdUsd: 0.01, oursUsd: 0 });
});

test("while they run, the list is the last days as before", () => {
  const l = buildPaidList(input("2026-12-27T00:00:00Z"), null);
  assert.ok(l.apis.every((a) => !a.stopped));
  assert.equal(l.totals.oursUsd, 0.02);
});
