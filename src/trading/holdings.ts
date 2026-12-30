/**
 * The positions and the records of buys and sells, kept usable while Upstash is not
 * (2026-12-31: it refused every command for about five hours, and nothing was sold).
 *
 *   read()    the positions from Upstash; when it does not answer, the copy kept here
 *   write()   to the copy at once, then to Upstash; what Upstash does not take waits in
 *             order and is written once it answers again (flush), so a sale made meanwhile
 *             is recorded, and its position is gone from the copy at once: not sold twice
 *   ready()   whether a buy may be considered: Upstash answers and nothing is waiting
 *
 * The copy and the waiting writes are also in a file, for a restart of the process. A new
 * deployment starts without that file unless Railway has a volume: if it starts while
 * Upstash is down there is nothing to sell from, and the watch outside reports it
 * (tradingHealth in select.ts, .github/workflows/trading-watch.yml).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { upstashConfigured } from "../store/upstash-rest";
import * as state from "./state";

type Rows = Record<string, unknown>;
export type Write =
  | { fn: "hashSet"; key: string; field: string; value: unknown }
  | { fn: "hashDel"; key: string; field: string }
  | { fn: "publish"; list: string; value: unknown; keep?: number }
  | { fn: "count"; day: string; prefix: string; field: keyof state.Day; add: number };

let copy = new Map<string, Rows>();
let waiting: Write[] = [];
let downSince: number | null = null;
let lastError: string | null = null;
let failedAt = 0;
/** Tries of the first waiting write that failed while Upstash took others: after three it is left out, or it would hold up the rest for good. */
let refused = 0;
let loaded = false;

const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 200);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/* ── The file ─────────────────────────────────────────────────────────────── */

const file = () => process.env.TRADING_COPY_FILE ?? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH ?? path.join(process.cwd(), "data"), "trading", "holdings.json");
function load(): void {
  if (loaded) return;
  loaded = true;
  if (!upstashConfigured()) return;
  try {
    const f = JSON.parse(fs.readFileSync(file(), "utf8")) as { copy: Record<string, Rows>; waiting: Write[] };
    copy = new Map(Object.entries(f.copy));
    waiting = f.waiting;
    if (waiting.length) downSince = Date.now();
  } catch {
    /* none yet */
  }
}
function save(): void {
  if (!upstashConfigured()) return;
  try {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ copy: Object.fromEntries(copy), waiting }));
    fs.renameSync(`${f}.tmp`, f);
  } catch (e) {
    console.warn(`[TRADING] holdings file: ${err(e)}`);
  }
}

/* ── Upstash ──────────────────────────────────────────────────────────────── */

function down(e: unknown): void {
  lastError = err(e);
  failedAt = Date.now();
  if (downSince === null) {
    downSince = Date.now();
    console.warn(`[TRADING] positions store not answering: the copy is used, no buys (${lastError})`);
  }
}
function up(): void {
  if (downSince === null || waiting.length) return;
  console.log(`[TRADING] positions store answering again after ${Math.round((Date.now() - downSince) / 60_000)} min`);
  downSince = null;
  lastError = null;
}

/** `again`: a try before may have arrived although its answer did not; a record is not added twice. */
async function send(w: Write, again: boolean): Promise<void> {
  if (w.fn === "hashSet") await state.hashSet(w.key, w.field, w.value);
  else if (w.fn === "hashDel") await state.hashDel(w.key, w.field);
  else if (w.fn === "count") await state.addDay(w.day, { [w.field]: w.add }, w.prefix);
  else {
    const s = JSON.stringify(w.value);
    if (again && (await state.listRange(w.list, 0, 9)).some((x) => JSON.stringify(x) === s)) return;
    await state.publishOrThrow(w.list, w.value, w.keep);
  }
}

const sameField = (a: Write, b: Write) => (a.fn === "hashSet" || a.fn === "hashDel") && (b.fn === "hashSet" || b.fn === "hashDel") && a.key === b.key && a.field === b.field;
function apply(rows: Rows, w: Write, key: string): void {
  if (w.fn === "hashSet" && w.key === key) rows[w.field] = clone(w.value);
  else if (w.fn === "hashDel" && w.key === key) delete rows[w.field];
}

/** One at a time, so writes reach Upstash in the order they were made. */
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

async function flushNow(): Promise<boolean> {
  load();
  if (!waiting.length) return true;
  const n = waiting.length;
  while (waiting.length) {
    try {
      await send(waiting[0], true);
    } catch (e) {
      down(e);
      const others = await state.setString("trading:store:probe", "1", 3600).then(() => true, () => false);
      refused = others ? refused + 1 : 0;
      if (refused < 3) break;
      const w = waiting[0];
      console.error(`[TRADING] record left out, refused three times: ${w.fn} ${"list" in w ? w.list : "key" in w ? w.key : w.field} (${err(e)})`);
    }
    refused = 0;
    waiting.shift();
  }
  if (waiting.length !== n) save();
  if (waiting.length) return false;
  console.log(`[TRADING] ${n} waiting record(s) written`);
  up();
  return true;
}
export const flush = () => locked(flushNow);

/** A hash of positions: Upstash's (with the writes still waiting), else the copy. Throws when there is neither. */
export function read<T>(key: string): Promise<{ rows: Record<string, T>; from: "store" | "copy" }> {
  return locked(async () => {
    await flushNow();
    try {
      const rows = (await state.hashGetAll<T>(key)) as Rows;
      for (const w of waiting) apply(rows, w, key);
      const before = JSON.stringify(copy.get(key));
      copy.set(key, clone(rows));
      if (before !== JSON.stringify(rows)) save();
      up();
      return { rows: rows as Record<string, T>, from: "store" as const };
    } catch (e) {
      down(e);
      const have = copy.get(key);
      if (!have) throw e;
      return { rows: clone(have) as Record<string, T>, from: "copy" as const };
    }
  });
}

/** Never throws: what Upstash does not take now is written later. */
export function write(...ws: Write[]): Promise<void> {
  load();
  // The copy at once, not behind the lock: a sold position is gone for whoever looks next.
  for (const w of ws) if (w.fn === "hashSet" || w.fn === "hashDel") {
    const rows = copy.get(w.key);
    if (rows) apply(rows, w, w.key);
  }
  return locked(async () => {
    // Just refused: not tried again for each position, so a review on the copy stays quick.
    if (!waiting.length || Date.now() - failedAt > 30_000) await flushNow();
    for (const w of ws) {
      if (!waiting.length) {
        try {
          await send(w, false);
          continue;
        } catch (e) {
          down(e);
        }
      }
      waiting = [...waiting.filter((x) => !sameField(x, w)), clone(w)];
    }
    save();
  });
}

/** Whether the copy still has it: a position sold while it was being quoted is not written back. */
export const has = (key: string, field: string): boolean => {
  load();
  const rows = copy.get(key);
  return !rows || field in rows;
};
export const inCopy = <T>(key: string): T[] => {
  load();
  return Object.values(copy.get(key) ?? {}) as T[];
};

/** Whether a buy may be considered. */
export async function ready(): Promise<boolean> {
  if (!(await flush())) return false;
  if (downSince === null) return true;
  try {
    await state.getString("trading:select:last");
    up();
    return true;
  } catch (e) {
    down(e);
    return false;
  }
}

export const storeStatus = () => ({ downSince, waiting: waiting.length, error: lastError });

/** Forget everything in memory, as a restarted process does. */
export function resetHoldingsForTest(): void {
  copy = new Map();
  waiting = [];
  downSince = null;
  lastError = null;
  failedAt = 0;
  refused = 0;
  loaded = false;
}
