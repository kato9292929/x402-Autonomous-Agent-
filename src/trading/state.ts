/**
 * Autonomous Trading state, in Upstash so it survives Railway restarts:
 * which webhook transactions were seen, the cooldown, the day's counters, the
 * "not used by Claude" streaks, Claude's full input/output per run, the runs
 * themselves (for the review) and the reviews that are due.
 *
 * Without Upstash (local runs, tests) the same state lives in memory.
 */
import { notePublished } from "../store/list-cache";
import { upstashCommand, upstashConfigured } from "../store/upstash-rest";

const DAY_S = 86_400;
const mem = {
  kv: new Map<string, string>(),
  hash: new Map<string, Map<string, number>>(),
  zset: new Map<string, number>(),
  lists: new Map<string, string[]>(),
};

const up = () => upstashConfigured();

/** True the first time a transaction is seen (kept 7 days). */
export async function firstSeen(tx: string): Promise<boolean> {
  const key = `trading:seen:${tx}`;
  if (up()) return (await upstashCommand<string | null>(["SET", key, "1", "NX", "EX", 7 * DAY_S])) === "OK";
  if (mem.kv.has(key)) return false;
  mem.kv.set(key, "1");
  return true;
}

/** True once for a key, ever. */
export async function claimOnce(key: string): Promise<boolean> {
  const at = new Date().toISOString();
  if (up()) return (await upstashCommand<string | null>(["SET", key, at, "NX"])) === "OK";
  if (mem.kv.has(key)) return false;
  mem.kv.set(key, at);
  return true;
}

export async function getString(key: string): Promise<string | null> {
  if (up()) return upstashCommand<string | null>(["GET", key]);
  return mem.kv.get(key) ?? null;
}

export async function setString(key: string, value: string, ttlSec?: number): Promise<void> {
  if (up()) {
    await upstashCommand(ttlSec ? ["SET", key, value, "EX", ttlSec] : ["SET", key, value]);
    return;
  }
  mem.kv.set(key, value);
}

export interface Day {
  data_usd: number;
  swap_usd: number;
  triggers: number;
  swaps: number;
  /** V2: select cycles, buys and sells sent. */
  selects: number;
  buys: number;
  sells: number;
}

export async function getDay(day: string, prefix = "trading"): Promise<Day> {
  const key = `${prefix}:day:${day}`;
  const out: Day = { data_usd: 0, swap_usd: 0, triggers: 0, swaps: 0, selects: 0, buys: 0, sells: 0 };
  if (up()) {
    const r = (await upstashCommand<string[] | null>(["HGETALL", key])) ?? [];
    for (let i = 0; i + 1 < r.length; i += 2) if (r[i] in out) out[r[i] as keyof Day] = Number(r[i + 1]) || 0;
    return out;
  }
  for (const [k, v] of mem.hash.get(key) ?? []) if (k in out) out[k as keyof Day] = v;
  return out;
}

export async function addDay(day: string, add: Partial<Day>, prefix = "trading"): Promise<void> {
  const key = `${prefix}:day:${day}`;
  for (const [field, v] of Object.entries(add)) {
    if (!v) continue;
    if (up()) await upstashCommand(["HINCRBYFLOAT", key, field, v]);
    else {
      const h = mem.hash.get(key) ?? new Map<string, number>();
      h.set(field, (h.get(field) ?? 0) + v);
      mem.hash.set(key, h);
    }
  }
  if (up()) await upstashCommand(["EXPIRE", key, 3 * DAY_S]);
}

/** Per data key: decisions in a row that did not use it. */
export async function getUnusedStreaks(): Promise<Record<string, number>> {
  if (up()) {
    const r = (await upstashCommand<string[] | null>(["HGETALL", "trading:unused"])) ?? [];
    const out: Record<string, number> = {};
    for (let i = 0; i + 1 < r.length; i += 2) out[r[i]] = Number(r[i + 1]) || 0;
    return out;
  }
  return Object.fromEntries(mem.hash.get("trading:unused") ?? []);
}

export async function setUnusedStreak(key: string, streak: number): Promise<void> {
  if (up()) {
    await upstashCommand(["HSET", "trading:unused", key, streak]);
    return;
  }
  const h = mem.hash.get("trading:unused") ?? new Map<string, number>();
  h.set(key, streak);
  mem.hash.set("trading:unused", h);
}

/** Append to a list aa.x402jp.com reads (newest first, last 1000). */
export async function publish(list: string, value: unknown, keep = 1000): Promise<void> {
  await publishOrThrow(list, value, keep).catch((err) => console.warn(`[TRADING] upstash ${list}: ${String(err)}`));
}

/** The same, for a record that must not be lost (holdings.ts writes it again later). */
export async function publishOrThrow(list: string, value: unknown, keep = 1000): Promise<void> {
  if (!up()) {
    const l = mem.lists.get(list) ?? [];
    l.unshift(JSON.stringify(value));
    mem.lists.set(list, l.slice(0, keep));
    return;
  }
  const raw = JSON.stringify(value);
  await upstashCommand(["LPUSH", list, raw]);
  notePublished(list, raw, keep);
  // The record is in: a failed trim is made up for by the next one.
  await upstashCommand(["LTRIM", list, 0, keep - 1]).catch((err) => console.warn(`[TRADING] upstash ${list}: ${String(err)}`));
}

/** Entries start..stop of a published list (newest first; stop −1 = all). */
export async function listRange<T>(list: string, start = 0, stop = -1): Promise<T[]> {
  const raw = up() ? ((await upstashCommand<string[] | null>(["LRANGE", list, start, stop])) ?? []) : (mem.lists.get(list) ?? []).slice(start, stop < 0 ? undefined : stop + 1);
  const out: T[] = [];
  for (const x of raw) {
    try {
      out.push(JSON.parse(x) as T);
    } catch {
      /* skip */
    }
  }
  return out;
}

/** A review due at `dueMs` for a run. */
export async function scheduleReview(runId: string, dueMs: number): Promise<void> {
  if (up()) await upstashCommand(["ZADD", "trading:reviews_due", dueMs, runId]);
  else mem.zset.set(runId, dueMs);
}

/** Reviews due by now, taken off the schedule (each returned once). */
export async function takeDueReviews(nowMs: number): Promise<string[]> {
  if (up()) {
    const ids = (await upstashCommand<string[] | null>(["ZRANGEBYSCORE", "trading:reviews_due", 0, nowMs])) ?? [];
    const taken: string[] = [];
    for (const id of ids) if (Number(await upstashCommand<number>(["ZREM", "trading:reviews_due", id])) === 1) taken.push(id);
    return taken;
  }
  const ids = [...mem.zset].filter(([, due]) => due <= nowMs).map(([id]) => id);
  for (const id of ids) mem.zset.delete(id);
  return ids;
}

/** Whole-hash JSON values (positions, blocked tokens). */
const jsonHash = new Map<string, Map<string, string>>();

export async function hashGetAll<T>(key: string): Promise<Record<string, T>> {
  const out: Record<string, T> = {};
  if (up()) {
    const r = (await upstashCommand<string[] | null>(["HGETALL", key])) ?? [];
    for (let i = 0; i + 1 < r.length; i += 2) {
      try {
        out[r[i]] = JSON.parse(r[i + 1]) as T;
      } catch {
        /* skip a broken entry */
      }
    }
    return out;
  }
  for (const [k, v] of jsonHash.get(key) ?? []) out[k] = JSON.parse(v) as T;
  return out;
}

export async function hashSet(key: string, field: string, value: unknown): Promise<void> {
  const s = JSON.stringify(value);
  if (up()) {
    await upstashCommand(["HSET", key, field, s]);
    return;
  }
  const h = jsonHash.get(key) ?? new Map<string, string>();
  h.set(field, s);
  jsonHash.set(key, h);
}

export async function hashDel(key: string, field: string): Promise<void> {
  if (up()) {
    await upstashCommand(["HDEL", key, field]);
    return;
  }
  jsonHash.get(key)?.delete(field);
}

/** Test helper: forget the in-memory state. */
export function resetMemoryState(): void {
  mem.kv.clear();
  mem.hash.clear();
  mem.zset.clear();
  mem.lists.clear();
  jsonHash.clear();
}
