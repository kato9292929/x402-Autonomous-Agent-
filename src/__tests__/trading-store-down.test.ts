/** 2026-12-31: Upstash stops answering. Sells go on from the copy, buys wait, the records are written afterwards, nothing is sold twice. */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
process.env.TRADING_DRY_RUN = "false";
process.env.TRADING_SOL_DRY_RUN = "false";
process.env.TRADING_CHAINS = "base,solana";
process.env.TRADING_MORPHO = "false";
process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "t";
const FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "holdings-")), "holdings.json");
process.env.TRADING_COPY_FILE = FILE;
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as holdings from "../trading/holdings";
import { exitPosition, exitReview, positions, resetSalesForTest, selectCycle, setSelectDepsForTest, tick, tradingHealth, type ExitRun, type SelectRun } from "../trading/select";
import type { ChainOps } from "../trading/chains";

/** Upstash, as much of it as this uses. `mode`: down = every command refused as at the plan limit; lost = done, but the answer does not arrive. */
let mode: "up" | "down" | "lost" | "readonly" = "up";
let refuse: ((c: string[]) => boolean) | null = null;
const kv = new Map<string, string>();
const hash = new Map<string, Map<string, string>>();
const list = new Map<string, string[]>();
const h = (k: string) => hash.get(k) ?? hash.set(k, new Map()).get(k)!;
function command(c: string[]): unknown {
  const [op, k, a, b] = c;
  if (op === "GET") return kv.get(k) ?? null;
  if (op === "SET") return kv.set(k, a), "OK";
  if (op === "HGETALL") return [...h(k)].flat();
  if (op === "HSET") return h(k).set(a, b), 1;
  if (op === "HDEL") return Number(h(k).delete(a));
  if (op === "HINCRBYFLOAT") return h(k).set(a, String(Number(h(k).get(a) ?? 0) + Number(b))), "1";
  if (op === "LPUSH") return list.set(k, [a, ...(list.get(k) ?? [])]), 1;
  if (op === "LRANGE") return (list.get(k) ?? []).slice(Number(a), Number(b) < 0 ? undefined : Number(b) + 1);
  if (op === "LTRIM" || op === "EXPIRE") return 1;
  throw new Error(op);
}
globalThis.fetch = (async (url: string, o: { body: string }) => {
  assert.equal(String(url), "https://upstash.test");
  const c = (JSON.parse(o.body) as unknown[]).map(String);
  const read = /^(GET|HGETALL|LRANGE)$/.test(c[0]);
  if (mode === "down" || (mode === "readonly" && !read) || refuse?.(c)) return new Response(JSON.stringify({ error: "ERR max requests limit exceeded" }), { status: 400 });
  const result = command(c);
  if (mode === "lost" && !read) throw new Error("timed out");
  return new Response(JSON.stringify({ result }));
}) as never;

const LIVE = "trading:positions:live";
let value = 10;
let wallet: bigint | null = null;
const sold: string[] = [];
const put = (token: string, o: object = {}) => h(LIVE).set(token, JSON.stringify({ chain: "base", token, symbol: token.toUpperCase(), decimals: 6, pool: "", source: "trending", venue: "uniswap", dryRun: false, amount: "1000", costUsd: 10, gasUsd: 0, openedAt: new Date(Date.now() - 3_600_000).toISOString(), runId: "r", last: null, ...o }));
const exits = () => (list.get("exit_runs") ?? []).map((x) => JSON.parse(x) as ExitRun);
const counted = () => [...hash].filter(([k]) => /^trading:day:/.test(k)).map(([, v]) => Number(v.get("sells") ?? 0)).reduce((a, x) => a + x, 0);
let chainOver: Partial<Record<keyof ChainOps, unknown>> = {};

beforeEach(() => {
  mode = "up";
  refuse = null;
  value = 10;
  wallet = null;
  chainOver = {};
  sold.length = 0;
  for (const m of [kv, hash, list]) m.clear();
  fs.rmSync(FILE, { force: true });
  holdings.resetHoldingsForTest();
  resetSalesForTest();
  kv.set("trading:performance:since", "2026-12-07T00:00:00Z");
  setSelectDepsForTest({
    market: () => ({ open: true, reason: "open", nyDate: "2026-12-30" }),
    morphoAssets: async () => null,
    morphoAfterSelect: async () => null,
    chain: (id) =>
      ({
        id, label: id, usdc: "usdc", prefix: id === "solana" ? "trading:sol" : "trading", norm: (a: string) => a, venues: ["uniswap"], reserveUsdc: 5,
        wallet: () => ({ id: "w", address: "a" }), usdcBalance: async () => 5, nativeBalance: async () => 1,
        tokenBalance: async () => wallet,
        quoteBack: async () => ({ valueUsd: value, venue: "uniswap", error: null }),
        swap: async (p: { tokenIn: string }) => (sold.push(p.tokenIn), { side: "sell", usd: value, dryRun: false, circle: { txHash: "0x1" }, receipt: { ok: true, amountOut: String(value * 1e6) } }),
        gasUsd: async () => 0,
        ...chainOver,
      }) as unknown as ChainOps,
  });
});

test("the stop loss works while Upstash is down; the sale is recorded once when it answers again, and is not sold again", async () => {
  put("a");
  put("b");
  await exitReview();
  mode = "down";
  value = 9;
  chainOver.quoteBack = async (t: string) => ({ valueUsd: t === "a" ? 9 : 10.5, venue: "uniswap", error: null });
  assert.deepEqual((await exitReview()).map((x) => [x.symbol, x.reason, x.realizedUsd]), [["A", "stop_loss", -1]]);
  assert.deepEqual(await exitReview(), [], "not sold twice while down");
  assert.ok(h(LIVE).has("a"), "Upstash still has it");
  assert.equal(tradingHealth().store.ok, false);
  mode = "up";
  assert.deepEqual(await exitReview(), []);
  assert.deepEqual([...h(LIVE).keys()], ["b"]);
  assert.deepEqual(exits().map((x) => [x.symbol, x.realizedUsd]), [["A", -1]]);
  assert.equal(list.get("perf_exits")?.length, 1);
  assert.equal(counted(), 1);
  assert.deepEqual(sold, ["a"]);
  assert.deepEqual(tradingHealth().store, { ok: true, downSince: null, waiting: 0 });
});

test("the profit lock seen while down is kept", async () => {
  put("a");
  await exitReview();
  mode = "down";
  value = 11.2;
  await exitReview();
  await exitReview();
  mode = "up";
  value = 10.8;
  await exitReview();
  assert.ok(JSON.parse(h(LIVE).get("a")!).lockedAt);
});

test("no buys while the positions cannot be read, or a sale is not recorded yet; the cycle runs when they can", async () => {
  await assert.rejects(async () => { mode = "down"; await positions(false); }, /cannot be read|limit exceeded/);
  await assert.rejects(selectCycle({ chain: "base" }), /no buys/);
  mode = "up";
  put("a");
  await exitReview();
  mode = "readonly";
  value = 9;
  const now = Date.now() + 86_400_000;
  await tick(now);
  assert.deepEqual(sold, ["a"]);
  assert.equal(list.get("select_runs"), undefined);
  assert.equal(kv.has("trading:select:last"), false, "the cycle is not used up");
  mode = "up";
  await tick(now + 60_000);
  assert.equal(exits().length, 1);
  assert.equal((list.get("select_runs") ?? []).map((x) => JSON.parse(x) as SelectRun).length, 2, "both chains");
});

test("a write that arrived although its answer did not is not recorded twice", async () => {
  put("a");
  await exitReview();
  value = 9;
  mode = "lost";
  await exitReview();
  mode = "up";
  await exitReview();
  assert.deepEqual([exits().length, list.get("perf_exits")?.length, h(LIVE).size, sold.length], [1, 1, 0, 1]);
});

test("a restart while Upstash is down goes on from the file; without a file it reports the stop", async () => {
  put("a");
  put("b");
  await exitReview();
  mode = "down";
  chainOver.quoteBack = async (t: string) => ({ valueUsd: t === "a" ? 9 : 10, venue: "uniswap", error: null });
  await exitReview();
  holdings.resetHoldingsForTest();
  assert.equal(tradingHealth().store.ok, false, "the waiting records are known at once");
  assert.deepEqual(await exitReview(), [], "a is sold, b is within its rules");
  chainOver.quoteBack = async () => ({ valueUsd: 9, venue: "uniswap", error: null });
  assert.deepEqual((await exitReview()).map((x) => x.symbol), ["B"]);
  mode = "up";
  await exitReview();
  assert.deepEqual([exits().map((x) => x.symbol), h(LIVE).size, sold], [["B", "A"], 0, ["a", "b"]]);

  put("c");
  fs.rmSync(FILE, { force: true });
  holdings.resetHoldingsForTest();
  mode = "down";
  const before = tradingHealth().reviewedAt;
  await exitReview();
  assert.equal(tradingHealth().reviewedAt, before, "a review without the positions does not count");
});

test("health: ok; then the review, a quote or the store missing for more than 15 minutes", async () => {
  put("a");
  await exitReview();
  const min = (n: number) => tradingHealth(Date.now() + n * 60_000);
  assert.deepEqual([min(0).ok, min(14).ok, min(0).positions], [true, true, 1]);
  assert.deepEqual(min(16).problems, ["review_stopped", "unquoted"]);
  mode = "down";
  await exitReview();
  assert.deepEqual(min(14).problems, []);
  assert.ok(min(16).problems.includes("store_down"));
  assert.doesNotMatch(JSON.stringify(min(16)), /upstash|limit/i, "no error text in public");
});

test("one position's error does not keep the others from being sold; a manual sell and the review do not both sell", async () => {
  put("a");
  put("b");
  chainOver.quoteBack = async (t: string) => {
    if (t === "a") throw new Error("boom");
    return { valueUsd: 9, venue: "uniswap", error: null };
  };
  assert.deepEqual((await exitReview()).map((x) => x.symbol), ["B"]);
  chainOver.quoteBack = async () => {
    await exitPosition("a", "manual", { dryRun: false });
    return { valueUsd: 9, venue: "uniswap", error: null };
  };
  assert.deepEqual(await exitReview(), []);
  put("c");
  await Promise.all([exitPosition("c", "manual", { dryRun: false }), exitPosition("c", "manual", { dryRun: false })]);
  assert.deepEqual([sold, h(LIVE).size], [["b", "a", "c"], 0]);
});

test("a record Upstash refuses for good does not hold up the rest", async () => {
  put("a");
  await exitReview();
  value = 9;
  refuse = (c) => c[0] === "LPUSH" && c[1] === "exit_runs";
  await exitReview();
  for (let i = 0; i < 3; i++) await holdings.flush();
  assert.equal(list.get("perf_exits")?.length, 1);
  assert.equal(await holdings.ready(), true);
});
