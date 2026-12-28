/** 2026-12-28: the stop loss is −5% (−10% before), also for positions bought before; tokenized stocks stay at −3%. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { settings } from "../trading/config";
import { exitRule } from "../trading/select";

const cfg = settings({});
const now = Date.parse("2026-12-28T11:00:00Z");

test("the default stop loss is 5; the other exits are unchanged", () => {
  assert.equal(cfg.stopLossPct, 5);
  assert.equal(cfg.takeProfitPct, 20);
  assert.equal(cfg.maxHoldMs, 48 * 3_600_000);
  assert.deepEqual([cfg.stockTakeProfitPct, cfg.stockStopLossPct, cfg.stockMaxHoldDays], [5, 3, 5]);
  assert.equal(settings({ TRADING_STOP_LOSS_PCT: "10" }).stopLossPct, 10, "a variable still wins over the default");
});

test("−4.9% is held, −5.0% is sold as a stop loss — a position bought before the change too", () => {
  for (const openedAt of ["2026-12-27T11:32:37.634Z", "2026-12-28T10:59:00.000Z"]) {
    assert.equal(exitRule({ openedAt }, -4.9, cfg, now), null, openedAt);
    assert.equal(exitRule({ openedAt }, -5, cfg, now), "stop_loss", openedAt);
    assert.equal(exitRule({ openedAt }, -6.19, cfg, now), "stop_loss", openedAt);
  }
});

test("a tokenized stock still stops at −3%, open or closed", () => {
  const p = { openedAt: "2026-12-23T17:32:19.096Z", stock: true };
  for (const open of [true, false]) {
    assert.equal(exitRule(p, -2.9, cfg, now, { open }), null);
    assert.equal(exitRule(p, -3, cfg, now, { open }), "stop_loss");
  }
});

test("the page says −5% and no longer −10%", () => {
  const read = (f: string) => fs.readFileSync(path.join(process.cwd(), "site", f), "utf8");
  assert.match(read("index.html"), /\+20%, −5% or 48 hours/);
  assert.match(read("index.html"), /\+20%・−5%・48 時間/);
  assert.match(read("ui.js"), /\+20% take profit, −5% stop loss, or after 48 hours/);
  assert.doesNotMatch(read("index.html") + read("ui.js"), /−10%/);
});
