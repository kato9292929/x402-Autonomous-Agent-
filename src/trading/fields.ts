/**
 * Which bought values Claude is shown (2026-12-24, config/claude-fields.json).
 *
 * Every value the cycle bought is still kept in the evidence book, checked
 * against when Claude cites it, and stored as bought; only the lines sent to
 * Claude are cut to the fields that were ever cited in the live records and the
 * ones a trade decision needs (price, 24h change, volume, liquidity, round trip,
 * Nansen's net buying, EDINET402's latest filings). XBRL figures: the latest
 * quarter and the one a year before it only. A pool's routing details are not shown.
 *
 * An id is read as <kind>.<symbol or ticker>.<field path> (aa.limits and
 * aa.positions have no symbol). Patterns match the field path segment by
 * segment: `*` any one segment (also inside one: `*_net_flow_usd`), `#` an array
 * index, `**` any number of segments, `@q` (XBRL quarterly) the latest quarter
 * or the one a year before it.
 */
import fs from "node:fs";
import path from "node:path";

export interface FieldsConfig {
  version: string;
  kinds: Record<string, { show: string[]; hidden?: Array<{ field: string; citedBefore: number }> }>;
}

let cached: { at: number; value: FieldsConfig | null } | null = null;
/** config/claude-fields.json (re-read at most once a minute); null: show every value, as before. */
export function fieldsConfig(): FieldsConfig | null {
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  let value: FieldsConfig | null = null;
  try {
    value = JSON.parse(fs.readFileSync(path.join(process.cwd(), "config", "claude-fields.json"), "utf8")) as FieldsConfig;
    if (!value?.kinds) value = null;
  } catch {
    value = null;
  }
  cached = { at: Date.now(), value };
  return value;
}

const WITH_SYMBOL: Record<string, Set<string>> = {
  coingecko: new Set(["trending", "pool", "token_info", "token_price"]),
  nansen: new Set(["who_bought_sold", "flow_intelligence", "tracked_buys", "netflow"]),
  aa: new Set(["roundtrip"]),
};

/** An id as its kind and field path: `coingecko.trending.REPPO.attributes.volume_usd.h24` → coingecko.trending, [attributes, volume_usd, h24]. */
export function fieldOf(id: string): { kind: string; owner: string | null; rest: string[] } {
  const s = id.split(".");
  if (s[0] === "edinet402") return s[1] === "signals" ? { kind: "edinet402.signals", owner: s[2] ?? null, rest: s.slice(3) } : { kind: "edinet402.company", owner: s[1] ?? null, rest: s.slice(2) };
  if (WITH_SYMBOL[s[0]]?.has(s[1])) return { kind: `${s[0]}.${s[1]}`, owner: s[2] ?? null, rest: s.slice(3) };
  return { kind: s.slice(0, 2).join("."), owner: null, rest: s.slice(2) };
}

/** The field path with array indices as `#`, the form the counts and the config use. */
export const fieldName = (id: string) => {
  const f = fieldOf(id);
  return [f.kind, ...f.rest.map((x) => (/^\d+$/.test(x) ? "#" : x))].join(".");
};

const segMatch = (pat: string, seg: string) => (pat === "*" ? true : pat === "#" ? /^\d+$/.test(seg) : pat.includes("*") ? new RegExp(`^${pat.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(seg) : pat === seg);

function match(pat: string[], rest: string[], q: (i: number, at: number) => boolean, i = 0, j = 0): boolean {
  if (i === pat.length) return j === rest.length;
  if (pat[i] === "**") {
    for (let k = j; k <= rest.length; k++) if (match(pat, rest, q, i + 1, k)) return true;
    return false;
  }
  if (j >= rest.length) return false;
  if (pat[i] === "@q") return /^\d+$/.test(rest[j]) && q(Number(rest[j]), j) && match(pat, rest, q, i + 1, j + 1);
  return segMatch(pat[i], rest[j]) && match(pat, rest, q, i + 1, j + 1);
}

/** The latest quarter and the one about a year before it, per XBRL metric: { metric: Set<index> }. */
export function quartersShown(company: unknown): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  const fin = (company as { financials?: Record<string, { quarterly?: Array<{ end?: string }> }> } | null)?.financials;
  if (!fin || typeof fin !== "object") return out;
  for (const [metric, m] of Object.entries(fin)) {
    const qs = Array.isArray(m?.quarterly) ? m.quarterly : [];
    if (!qs.length) continue;
    const keep = new Set<number>([0]);
    const end0 = Date.parse(String(qs[0]?.end ?? ""));
    if (Number.isFinite(end0)) {
      let best: { i: number; off: number } | null = null;
      qs.forEach((x, i) => {
        const days = (end0 - Date.parse(String(x?.end ?? ""))) / 86_400_000;
        if (i > 0 && days >= 330 && days <= 400 && (!best || Math.abs(days - 365) < best.off)) best = { i, off: Math.abs(days - 365) };
      });
      if (best) keep.add((best as { i: number }).i);
    }
    out.set(metric, keep);
  }
  return out;
}

/** Whether an id is shown to Claude. `company` is the EDINET402 answer the id belongs to (for `@q`). */
export function shown(id: string, cfg: FieldsConfig | null = fieldsConfig(), company?: unknown): boolean {
  if (!cfg) return true;
  const f = fieldOf(id);
  const k = cfg.kinds[f.kind];
  if (!k) return true; // a kind the config does not know: shown, as before
  const qs = company !== undefined && company !== null && typeof company === "object" ? quartersOf(company as object) : null;
  // `@q` sits right after financials.<metric>.quarterly: the metric is two segments before it.
  const q = (i: number, at: number) => !qs || (qs.get(f.rest[at - 2] ?? "")?.has(i) ?? false);
  return k.show.some((p) => (p === "" ? f.rest.length === 0 : match(p.split("."), f.rest, q)));
}

const quarterCache = new WeakMap<object, Map<string, Set<number>>>();
const quartersOf = (company: object) => {
  let v = quarterCache.get(company);
  if (!v) quarterCache.set(company, (v = quartersShown(company)));
  return v;
};
