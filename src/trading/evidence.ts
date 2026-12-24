/**
 * Citations (2026-12-23): Claude must rest a pick on the data the cycle bought,
 * cited by id, and the code checks every citation before anything is bought.
 *
 * Every value Claude is given gets an id that says where it came from — the
 * seller, the endpoint, the token and the field (the field names as the seller
 * sent them): `coingecko.token_price.NVDAx.h24_price_change_percentage`,
 * `edinet402.ANT.current_reports.0.items.0.item`, `nansen.who_bought_sold.SPYx.data.0.bought_volume_usd`.
 * Each id is tied to the x402 payment that bought it (the tx), "free" (a 404
 * or an empty answer EDINET402 does not charge for), or "computed" (AA's own
 * quotes and limits, `aa.…`). Claude is given "`id` = value" lines.
 *
 * Claude answers with claims, each with its citations (id and value). The
 * check:
 *   - every claim cites at least one id, and every id is one the cycle has;
 *   - every cited value equals the stored one: numbers within the rounding
 *     shown (half a unit of the last digit written, K/M/B and % allowed) or
 *     0.1% of the value, whichever is larger, sign ignored ("down 7.1%" for
 *     −7.1); text equal, or the stored text starting with it (a date for a
 *     timestamp);
 *   - every number and date written in a claim is one of that claim's cited
 *     values (words such as 8-K, 13D, h24, 2x are not numbers);
 *   - a buy cites at least one value that is not a price: Nansen or EDINET402
 *     (an EDINET402 "no filings" counts).
 * A failed answer is sent back once with what failed; a second failure is
 * recorded as "見送り（引用不一致）" and nothing is bought.
 */

export type EvidenceSource = { seller: string; endpoint: string; tx: string | null; paid: "x402" | "free" | "computed" | "earlier"; usd: number | null };
export interface EvidenceItem {
  id: string;
  value: string | number | boolean | null;
  source: EvidenceSource;
}

const MAX_LEAVES = 250;
const MAX_TEXT = 300;
const safeKey = (k: string) => k.replace(/[\s.`=]+/g, "_");

/** Which ids are sent to Claude (config/claude-fields.json); `root` is the answer the id belongs to. */
export type ShowFilter = (id: string, root?: unknown) => boolean;

/** Every leaf kept and checkable, however many are shown (a guard against a runaway answer). */
const MAX_KEPT = 20_000;

export class EvidenceBook {
  readonly items = new Map<string, EvidenceItem>();
  /** Lines sent to Claude, and values kept but not sent. */
  readonly counts = { shown: 0, hidden: 0 };

  constructor(private readonly show: ShowFilter = () => true) {}

  /** One value, always kept; returns its line, or "" when it is not sent to Claude. */
  put(id: string, value: unknown, source: EvidenceSource, root?: unknown): string {
    const v: EvidenceItem["value"] =
      value === null || value === undefined ? null : typeof value === "number" || typeof value === "boolean" ? value : String(value).slice(0, MAX_TEXT);
    this.items.set(id, { id, value: v, source });
    if (!this.show(id, root)) {
      this.counts.hidden++;
      return "";
    }
    this.counts.shown++;
    return `\`${id}\` = ${typeof v === "string" ? JSON.stringify(v) : String(v)}`;
  }

  /** Every leaf of a JSON answer under `prefix` (field names kept), all kept; returns the lines sent to Claude (at most `max`). */
  add(prefix: string, json: unknown, source: EvidenceSource, max = MAX_LEAVES): string[] {
    const lines: string[] = [];
    let kept = 0;
    let cut = 0;
    const one = (path: string, v: unknown) => {
      if (kept++ >= MAX_KEPT) return;
      const line = this.put(path, v, source, json);
      if (!line) return;
      if (lines.length >= max) {
        cut++;
        return;
      }
      lines.push(line);
    };
    const walk = (x: unknown, path: string) => {
      if (Array.isArray(x)) {
        if (!x.length) one(path, "(empty list)");
        x.forEach((v, i) => walk(v, `${path}.${i}`));
      } else if (x && typeof x === "object") {
        const e = Object.entries(x as Record<string, unknown>);
        if (!e.length) one(path, "(empty)");
        for (const [k, v] of e) walk(v, `${path}.${safeKey(k)}`);
      } else one(path, x);
    };
    walk(json, prefix);
    if (cut) lines.push(`(${cut} more values under ${prefix} not shown)`);
    return lines;
  }

  get(id: string): EvidenceItem | undefined {
    return this.items.get(id);
  }
}

/** A number as written ("−7.1%", "$3.9M", "1,250") with half a unit of its last digit. */
export function parseNumber(s: string): { n: number; half: number } | null {
  const t = String(s).trim().replace(/[−–]/g, "-").replace(/^\+/, "").replace(/^\$/, "").replace(/^(-)\$/, "$1");
  const m = t.match(/^(-?)\$?(\d[\d,]*)(?:\.(\d+))?\s*(%|[kKmMbB])?$/);
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[4] ?? "").toLowerCase()] ?? 1;
  const digits = (m[2] ?? "").replace(/,/g, "") + (m[3] ? `.${m[3]}` : "");
  const n = Number(digits) * mult * (m[1] ? -1 : 1);
  if (!Number.isFinite(n)) return null;
  return { n, half: 0.5 * 10 ** -(m[3]?.length ?? 0) * mult };
}

/** Whether a cited value is the stored one. */
export function valueMatches(cited: string, stored: EvidenceItem["value"]): boolean {
  if (stored === null) return /^(null|none|n\/a|-)$/i.test(cited.trim());
  const c = parseNumber(cited);
  const s = typeof stored === "number" ? { n: stored, half: 0 } : parseNumber(String(stored));
  if (c && s) return Math.abs(Math.abs(c.n) - Math.abs(s.n)) <= Math.max(c.half, 0.001 * Math.abs(s.n), 1e-9);
  const a = cited.trim().toLowerCase().replace(/^"|"$/g, "");
  const b = String(stored).trim().toLowerCase();
  return a === b || (a.length >= 4 && b.startsWith(a));
}

/** The numbers and dates written in a claim (words such as 8-K, 13D, h24, 24h, 2x are not numbers). */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  const dateRe = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?/g;
  for (const m of text.matchAll(dateRe)) out.push(m[0]);
  // A clock time (13:00, 16:05:00) is one value, not two numbers.
  const timeRe = /(?<![\d:])\d{1,2}:\d{2}(?::\d{2})?(?![\d:])/g;
  const noDates = text.replace(dateRe, " ");
  for (const m of noDates.matchAll(timeRe)) out.push(m[0]);
  const rest = noDates.replace(timeRe, " ");
  const re = /[-+−]?\$?\d[\d,]*(?:\.\d+)?/g;
  for (const m of rest.matchAll(re)) {
    const start = m.index!;
    let token = m[0].replace(/,+$/, "");
    const before = rest[start - 1] ?? " ";
    const end = start + m[0].length;
    const after = rest.slice(end);
    // Part of a word or code: h24, NVDA1, 8-K, 13D, 24h, 2x, 1.5x.
    if (/[A-Za-z0-9_]/.test(before)) continue;
    if (/^-[A-Za-z]/.test(after)) continue;
    const suffix = after.match(/^\s?(%|[kKmMbB])(?![A-Za-z])/);
    if (suffix) token += suffix[1];
    else if (/^[A-Za-z_]/.test(after)) continue;
    // A leading minus or plus belongs to the number only when it touches it ("-7.1%", not "range 1-2").
    if (/^[-+−]/.test(token) && /[0-9]/.test(before)) token = token.slice(1);
    out.push(token);
  }
  return out;
}

export type CitationFailureKind = "no_citation" | "unknown_id" | "value_mismatch" | "uncited_number" | "no_non_price_citation";
export interface CitationFailure {
  kind: CitationFailureKind;
  claim: number;
  detail: string;
}
export interface Claim {
  claim: string;
  citations: Array<{ id: string; value: string }>;
}

export const TOLERANCE_RULE =
  "numbers: within half a unit of the last digit written (K/M/B and % allowed) or 0.1% of the stored value, whichever is larger, sign ignored; text: equal, or the stored text starting with the cited text (4+ characters)";

/** Pure: what is wrong with an answer's citations. */
export function checkCitations(answer: { action: string; claims: Claim[] }, book: EvidenceBook, o: { requireNonPrice: boolean }): CitationFailure[] {
  const out: CitationFailure[] = [];
  if (!answer.claims.length) out.push({ kind: "no_citation", claim: -1, detail: "no claims: every decision states its reasons as claims with citations" });
  answer.claims.forEach((c, i) => {
    if (!c.citations.length) out.push({ kind: "no_citation", claim: i, detail: `claim ${i + 1} cites nothing: "${c.claim.slice(0, 120)}"` });
    const values: string[] = [];
    for (const x of c.citations) {
      const item = book.get(x.id);
      if (!item) {
        out.push({ kind: "unknown_id", claim: i, detail: `claim ${i + 1} cites ${x.id}, which this cycle did not buy or compute` });
        continue;
      }
      if (!valueMatches(x.value, item.value)) out.push({ kind: "value_mismatch", claim: i, detail: `claim ${i + 1} cites ${x.id} = ${x.value}, but it is ${JSON.stringify(item.value)}` });
      values.push(x.value, String(item.value));
    }
    for (const n of numbersIn(c.claim)) {
      const ok = values.some((v) => valueMatches(n, v) || (/^\d{4}-\d{2}-\d{2}/.test(n) && String(v).includes(n.slice(0, 10))) || (/^\d{1,2}:\d{2}/.test(n) && String(v).includes(n)));
      if (!ok) out.push({ kind: "uncited_number", claim: i, detail: `claim ${i + 1} writes ${n}, which none of its citations hold` });
    }
  });
  if (o.requireNonPrice && answer.action === "buy") {
    const nonPrice = answer.claims.some((c) => c.citations.some((x) => /^(nansen|edinet402)\./.test(x.id) && book.get(x.id)));
    if (!nonPrice) out.push({ kind: "no_non_price_citation", claim: -1, detail: "a buy must cite at least one value that is not a price: Nansen (nansen.…) or EDINET402 (edinet402.…, a 'no filings' counts)" });
  }
  return out;
}

/** The cited values with where they came from, for the records. */
export function resolveCitations(claims: Claim[], book: EvidenceBook) {
  return claims.flatMap((c) =>
    c.citations.map((x) => {
      const item = book.get(x.id);
      return { id: x.id, cited: x.value, stored: item ? item.value : null, seller: item?.source.seller ?? null, endpoint: item?.source.endpoint ?? null, tx: item?.source.tx ?? null, paid: item?.source.paid ?? null, usd: item?.source.usd ?? null };
    })
  );
}
