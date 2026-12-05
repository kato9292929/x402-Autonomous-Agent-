/**
 * Autonomous Trading state, in Upstash so it survives Railway restarts:
 * which webhook transactions were seen, the cooldown, the day's counters, the
 * "not used by Claude" streaks, Claude's full input/output per run, the runs
 * themselves (for the review) and the reviews that are due.
 *
 * Without Upstash (local runs, tests) the same state lives in memory.
 */
import { upstashCommand, upstashConfigured } from "../store/upstash-rest";

const DAY_S = 86_400;
const mem = {
  kv: new Map<string, string>(),
  hash: new Map<string, Map<string, number>>(),
  zset: new Map<string, number>(),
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
}

export async function getDay(day: string): Promise<Day> {
  const key = `trading:day:${day}`;
  const out: Day = { data_usd: 0, swap_usd: 0, triggers: 0, swaps: 0 };
  if (up()) {
    const r = (await upstashCommand<string[] | null>(["HGETALL", key])) ?? [];
    for (let i = 0; i + 1 < r.length; i += 2) if (r[i] in out) out[r[i] as keyof Day] = Number(r[i + 1]) || 0;
    return out;
  }
  for (const [k, v] of mem.hash.get(key) ?? []) if (k in out) out[k as keyof Day] = v;
  return out;
}

export async function addDay(day: string, add: Partial<Day>): Promise<void> {
  const key = `trading:day:${day}`;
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
export async function publish(list: string, value: unknown): Promise<void> {
  if (!up()) return;
  try {
    await upstashCommand(["LPUSH", list, JSON.stringify(value)]);
    await upstashCommand(["LTRIM", list, 0, 999]);
  } catch (err) {
    console.warn(`[TRADING] upstash ${list}: ${String(err)}`);
  }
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

export interface WebhookSeen {
  at: string;
  status: number;
  type: string | null;
  events: number;
  /** Largest swap in the delivery, USD. */
  maxUsd: number | null;
  result: string;
}

/** Every webhook delivery: a count per HTTP status we answered, and the last one (kept 7 days). */
export async function recordWebhook(w: WebhookSeen): Promise<void> {
  try {
    if (up()) {
      await upstashCommand(["HINCRBY", "trading:webhook:counts", String(w.status), 1]);
      await upstashCommand(["EXPIRE", "trading:webhook:counts", 7 * DAY_S]);
      await upstashCommand(["SET", "trading:webhook:last", JSON.stringify(w), "EX", 7 * DAY_S]);
      return;
    }
    const h = mem.hash.get("trading:webhook:counts") ?? new Map<string, number>();
    h.set(String(w.status), (h.get(String(w.status)) ?? 0) + 1);
    mem.hash.set("trading:webhook:counts", h);
    mem.kv.set("trading:webhook:last", JSON.stringify(w));
  } catch (err) {
    console.warn(`[TRADING] webhook log: ${String(err)}`);
  }
}

export async function webhookSeen(): Promise<{ counts: Record<string, number>; last: WebhookSeen | null }> {
  let counts: Record<string, number> = {};
  if (up()) {
    const r = (await upstashCommand<string[] | null>(["HGETALL", "trading:webhook:counts"])) ?? [];
    for (let i = 0; i + 1 < r.length; i += 2) counts[r[i]] = Number(r[i + 1]) || 0;
  } else counts = Object.fromEntries(mem.hash.get("trading:webhook:counts") ?? []);
  const last = await getString("trading:webhook:last");
  return { counts, last: last ? (JSON.parse(last) as WebhookSeen) : null };
}

/** Test helper: forget the in-memory state. */
export function resetMemoryState(): void {
  mem.kv.clear();
  mem.hash.clear();
  mem.zset.clear();
}
