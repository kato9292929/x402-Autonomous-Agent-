/**
 * The published lists (select_runs, exit_runs, perf_*, event_*, morpho_runs) as
 * the pages read them: fetched from Upstash once, kept in memory, and kept
 * current by the same process as it publishes. Before this, one visit to the
 * top page read every stored run several times over, and on 2026-12-30 the
 * database reached its plan's limit and refused all commands.
 *
 * Display only. Trading (positions, caps, cooldowns) reads Upstash directly.
 */
import { upstashCommand } from "./upstash-rest";

/** Another process may write too (a one-shot job), so a list is read again after this long. */
export const LIST_TTL_MS = 3_600_000;
/** After a refused read, the next try waits this long. */
export const RETRY_MS = 60_000;

interface Entry {
  rows: string[] | null;
  at: number;
  inflight: Promise<string[]> | null;
  /** A publish landed while a read was under way: read once more next time. */
  dirty: boolean;
  failedAt: number;
  error: unknown;
}
const lists = new Map<string, Entry>();
const entry = (key: string): Entry => {
  let e = lists.get(key);
  if (!e) lists.set(key, (e = { rows: null, at: 0, inflight: null, dirty: false, failedAt: 0, error: null }));
  return e;
};

async function read(key: string, now: number): Promise<string[]> {
  const e = entry(key);
  if (e.rows && now - e.at < LIST_TTL_MS) return e.rows;
  if (e.inflight) return e.inflight;
  if (e.failedAt && now - e.failedAt < RETRY_MS) {
    if (e.rows) return e.rows;
    throw e.error;
  }
  e.dirty = false;
  e.inflight = upstashCommand<string[] | null>(["LRANGE", key, 0, -1])
    .then((r) => {
      e.rows = r ?? [];
      e.at = e.dirty ? 0 : now;
      e.failedAt = 0;
      return e.rows;
    })
    .catch((err: unknown) => {
      e.failedAt = now;
      e.error = err;
      if (!e.rows) throw err;
      console.warn(`[LISTS] ${key}: showing the copy in memory (${String(err).slice(0, 120)})`);
      return e.rows;
    })
    .finally(() => {
      e.inflight = null;
    });
  return e.inflight;
}

/** The newest `limit` entries (all without one), parsed; broken entries are skipped. */
export async function cachedList<T>(key: string, limit?: number, now = Date.now()): Promise<T[]> {
  const rows = await read(key, now);
  const out: T[] = [];
  for (const s of limit === undefined ? rows : rows.slice(0, limit)) {
    try {
      out.push(JSON.parse(s) as T);
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Called after an entry was stored, so the copy in memory follows without another read. */
export function notePublished(key: string, raw: string, keep: number): void {
  const e = lists.get(key);
  if (!e) return;
  if (e.inflight) e.dirty = true;
  if (e.rows) e.rows = [raw, ...e.rows].slice(0, keep);
}

/** Small stores that other jobs write: one read per key every few minutes, shared by all visitors. */
const memos = new Map<string, { at: number; value: Promise<unknown> }>();
export function memo<T>(key: string, ttlMs: number, load: () => Promise<T>, now = Date.now()): Promise<T> {
  const hit = memos.get(key);
  if (hit && now - hit.at < ttlMs) return (hit.value as Promise<T>).then((v) => structuredClone(v));
  const value = load();
  memos.set(key, { at: now, value });
  value.catch(() => memos.delete(key));
  return value.then((v) => structuredClone(v));
}

/** Tests only. */
export function clearListCache(): void {
  lists.clear();
  memos.clear();
}
