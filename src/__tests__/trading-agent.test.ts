/**
 * Autonomous Trading's run, on Railway: dedupe, cooldown, the $10 reserve
 * kept for the 06:00 purchases (data and buys), and the record. No network:
 * sources and balances are stubbed, state is in memory.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.UNISWAP_API_KEY;
process.env.CIRCLE_EVM_WALLET_ID = "w-1";
process.env.CIRCLE_EVM_WALLET_ADDRESS = "0xAE7C34B72D0f49605ee2448C5f0D0eCFB4fcfeC8";
delete process.env.CIRCLE_API_KEY;
delete process.env.CIRCLE_ENTITY_SECRET;

import { accept, run, setTradingDepsForTest } from "../trading/agent";
import { resetMemoryState, getDay } from "../trading/state";
import { jstDay } from "../trading/config";

const POOL = "0x6c561b446416e1a00e8e93e221854d6ea4171372";
const ev = (tx: string, usd = 120_000) => ({ source: "chain" as const, pool: POOL, tx, usd, direction: 1 as const });
let loads = 0;

beforeEach(() => {
  resetMemoryState();
  loads = 0;
  setTradingDepsForTest({
    loadSources: async () => {
      loads++;
      return { items: [], generatedAt: null, catalog: new Map() };
    },
    usdcBalance: async () => 30,
  });
});

test("a swap wakes it: the first runs, the same tx and anything inside the cooldown do not", async () => {
  const a = await accept(ev("0xa"), { wait: true });
  assert.equal(a.accepted, true);
  assert.equal((await accept(ev("0xa"), { wait: true })).accepted, false);
  const c = await accept(ev("0xb"), { wait: true });
  assert.equal(c.accepted, false);
  assert.match(c.reason, /cooldown/);
  // A manual test run is neither blocked by nor starts the cooldown.
  assert.equal((await accept(ev("manual-1"), { manual: true, wait: true })).accepted, true);
  assert.equal((await getDay(jstDay())).triggers, 2);
});

test("reserve: no data is bought when the USDC above $10 is less than one trigger's budget", async () => {
  setTradingDepsForTest({ usdcBalance: async () => 10.03, loadSources: async () => { loads++; return { items: [], generatedAt: null, catalog: new Map() }; } });
  const r = await run(ev("0xc"));
  assert.equal(loads, 0, "Seller Probe not even read");
  assert.equal(r.research.bought.length, 0);
  assert.match(r.notes.join(" "), /above the \$10 reserve/);
  assert.equal(r.reserve.usdcAtStart, 10.03);
  assert.equal(r.decision.action, "hold");
});

test("reserve: a buy that would take USDC below $10 is not sent; the record keeps why", async () => {
  setTradingDepsForTest({ usdcBalance: async () => 10.5 });
  const r = await run(ev("0xd"), { manual: true, force: { side: "buy", usd: 1 } });
  assert.equal(r.plan!.refused, "would take USDC 10.50 below the $10 reserve");
  assert.equal(r.swap, null);
  assert.equal(r.wallets.x402, r.wallets.swap, "one wallet");
});

test("caps: over the per-swap cap is refused, not cut down; with keys missing nothing is sent", async () => {
  const over = await run(ev("0xe"), { manual: true, force: { side: "buy", usd: 6 } });
  assert.equal(over.plan!.refused, "over the per-swap cap $5");
  const ok = await run(ev("0xf"), { manual: true, force: { side: "buy", usd: 1 } });
  assert.equal(ok.plan!.refused, null);
  assert.equal(ok.swap, null);
  assert.match(ok.notes.join(" "), /not configured: swap not attempted/);
  assert.equal(ok.dryRun, true, "dry run by default");
});

import { watchTick, MAX_RANGE, START_BACK } from "../trading/watch";
import { getString, setString } from "../trading/state";

const T = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const w = (v: bigint) => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, "0");
const swapLog = (usdc: number, tx: string, block: number) => ({
  address: POOL, topics: [T], transactionHash: tx, blockNumber: "0x" + block.toString(16),
  data: "0x" + w(-1n) + w(BigInt(Math.round(usdc * 1e6))) + "0".repeat(320),
});

function fakeRpc(head: number, logs: unknown[]) {
  const calls: Array<{ method: string; params: any[] }> = [];
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    calls.push({ method, params: params as any[] });
    if (method === "eth_blockNumber") return ("0x" + head.toString(16)) as T;
    if (method === "eth_getLogs") return logs as T;
    throw new Error("unexpected " + method);
  };
  return { rpc, calls };
}

test("watch: reads the pool's Swap logs since its last look and wakes on the largest ≥ $50,000", async () => {
  const woke: any[] = [];
  const wake = async (e: any) => { woke.push(e); return { accepted: true, reason: "started" }; };
  // First look: the last minute only.
  let f = fakeRpc(1_000_000, [swapLog(20_000, "0x1", 999_900), swapLog(80_000, "0x2", 999_950), swapLog(300_000, "0x3", 999_990)]);
  let s = await watchTick(wake, { rpc: f.rpc, now: Date.parse("2026-12-06T00:00:00Z") });
  const q = f.calls.find((c) => c.method === "eth_getLogs")!.params[0];
  assert.equal(q.fromBlock, "0x" + (1_000_000 - START_BACK).toString(16));
  assert.deepEqual(q.address, [POOL]);
  assert.deepEqual(q.topics, [T]);
  assert.equal(woke.length, 1);
  assert.equal(woke[0].tx, "0x3");
  assert.equal(woke[0].usd, 300_000);
  assert.equal(s.large, 2);
  assert.equal(await getString("trading:watch:last_block"), "1000000");
  // Next look starts after the last block read.
  f = fakeRpc(1_000_300, []);
  s = await watchTick(wake, { rpc: f.rpc, now: Date.parse("2026-12-06T00:01:00Z") });
  assert.equal(f.calls.find((c) => c.method === "eth_getLogs")!.params[0].fromBlock, "0x" + (1_000_001).toString(16));
  assert.match(s.result, /no swap ≥ \$50000/);
});

test("watch: inside the cooldown no logs are read; after a long gap it restarts from the last minute", async () => {
  const wake = async () => ({ accepted: true, reason: "started" });
  await setString("trading:watch:last_block", "2000000");
  await setString("trading:last_trigger", "2026-12-06T00:00:00.000Z");
  let f = fakeRpc(2_000_300, []);
  let s = await watchTick(wake, { rpc: f.rpc, now: Date.parse("2026-12-06T00:10:00Z") });
  assert.equal(f.calls.some((c) => c.method === "eth_getLogs"), false);
  assert.match(s.result, /cooldown/);
  assert.equal(await getString("trading:watch:last_block"), "2000300");
  f = fakeRpc(2_000_300 + MAX_RANGE + 50, []);
  await watchTick(wake, { rpc: f.rpc, now: Date.parse("2026-12-06T02:00:00Z") });
  assert.equal(f.calls.find((c) => c.method === "eth_getLogs")!.params[0].fromBlock, "0x" + (2_000_300 + MAX_RANGE + 50 - START_BACK).toString(16));
});
