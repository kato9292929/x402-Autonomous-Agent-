import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { cachedList, clearListCache, LIST_TTL_MS, memo, RETRY_MS } from "../store/list-cache";
import { publish } from "../trading/state";

const realFetch = globalThis.fetch;
let calls: unknown[][] = [];
let db: Record<string, string[]> = {};
let refuse = false;

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = "https://db.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "t";
  calls = [];
  db = { select_runs: ['{"id":"b"}', "broken", '{"id":"a"}'] };
  refuse = false;
  clearListCache();
  globalThis.fetch = (async (_u: unknown, init: { body: string }) => {
    const c = JSON.parse(init.body) as [string, string, string];
    calls.push(c);
    if (refuse) return new Response('{"error":"ERR plan limits"}', { status: 403 });
    if (c[0] === "LRANGE") return Response.json({ result: db[c[1]] ?? [] });
    if (c[0] === "LPUSH") db[c[1]] = [c[2], ...(db[c[1]] ?? [])];
    return Response.json({ result: 1 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  clearListCache();
});
const reads = () => calls.filter((c) => c[0] === "LRANGE").length;

test("many visitors, one read; a published run shows without another read", async () => {
  const all = await Promise.all([1, 2, 3].map(() => cachedList<{ id: string }>("select_runs")));
  assert.deepEqual(all[2].map((r) => r.id), ["b", "a"]);
  await publish("select_runs", { id: "c" });
  assert.deepEqual((await cachedList<{ id: string }>("select_runs", 1)).map((r) => r.id), ["c"]);
  assert.equal(reads(), 1);
  await cachedList("select_runs", undefined, Date.now() + LIST_TTL_MS + 1);
  assert.equal(reads(), 2);
});

test("a refused read shows the copy in memory; without one it is an error, and is not retried at once", async () => {
  await cachedList("select_runs");
  refuse = true;
  const later = Date.now() + LIST_TTL_MS + 1;
  assert.equal((await cachedList("select_runs", undefined, later)).length, 2);
  await assert.rejects(cachedList("exit_runs", undefined, later), /plan limits/);
  const n = reads();
  await assert.rejects(cachedList("exit_runs", undefined, later + RETRY_MS - 1), /plan limits/);
  assert.equal(reads(), n);
  refuse = false;
  assert.deepEqual(await cachedList("exit_runs", undefined, later + RETRY_MS), []);
});

test("a caller cannot change what the next visitor gets, and a failure is not kept", async () => {
  let n = 0;
  const load = async () => {
    if (++n === 1) throw new Error("down");
    return [{ v: 1 }];
  };
  await assert.rejects(memo("k", 1000, load));
  (await memo("k", 1000, load))[0].v = 9;
  assert.equal((await memo("k", 1000, load))[0].v, 1);
  assert.equal(n, 2);
});
