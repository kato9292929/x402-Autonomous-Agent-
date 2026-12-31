/**
 * Nansen's wallet labels are not shown publicly (2026-12-30): its redistribution
 * guidelines rule them out on any page or API. Every public answer built from the
 * select runs (/api/events, /decisions and its feeds, /api/decisions,
 * /api/trading/performance) goes through publicRuns(), which returns copies with
 *   - each wallet label replaced by the wallet's short address, in Claude's claims
 *     and reasons, the cited values and the check's messages;
 *   - the tracked wallets' trades (smartMoney.trackedBuys) left out.
 * The stored records and what Claude is given are not changed.
 *
 * Which names are labels is read from the run itself: its citations, and the data
 * Claude was given (trading:llm:<run>, kept 30 days). They are kept per run in
 * trading:nansen:labels (internal), so the pages stay clean after those 30 days.
 */
import * as state from "../trading/state";
import type { SelectRunRecord } from "./event-store";

export interface RunLabel {
  /** The evidence row, e.g. nansen.who_bought_sold.VVV.data.3 ("" when unknown). */
  path: string;
  label: string;
  /** The wallet's address, shortened (0x + 6, or a base58 address's first 8); null when the answer had none. */
  short: string | null;
}

export const REMOVED = "[label removed]";
const LABELS_KEY = "trading:nansen:labels";
/** Names Nansen also gives to flow-intelligence's groups ("smart trader flow"): replaced only when they stand as a wallet's label. */
const GROUP_NAMES = new Set(["Smart Trader", "Whale", "Fund", "Exchange", "Public Figure"]);
/** An alias this short is more likely a token's name. */
const MIN_ALIAS = 6;

const SHORT = String.raw`0x[0-9a-fA-F]{6}|(?!Verified\])[1-9A-HJ-NP-Za-km-z]{8}`;
const shortOf = (address: string): string | null => (/^0x[0-9a-fA-F]{40}$/.test(address) ? address.slice(0, 8).toLowerCase() : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) ? address.slice(0, 8) : null);
const shortIn = (label: string): string | null => label.match(new RegExp(String.raw`\[(${SHORT})\]\s*$`))?.[1] ?? null;
const shown = (short: string | null) => (short ? `${short}…` : REMOVED);
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The label's words: no leading emoji, no trailing [address]. */
const nameOf = (label: string) => label.replace(/\s*\[[^\]]*\]\s*$/, "").replace(/^[^\p{L}\p{N}$"]+/u, "").trim();
/** The entity alone: "Acme" for "Acme Market Making" and "Acme: SOL Millionaire". */
const entityOf = (name: string): string | null => {
  const e = name.match(/^([^:]+):\s/)?.[1] ?? name.match(/^(.+?)\s+Market Making$/)?.[1] ?? null;
  return e && e.trim().length >= MIN_ALIAS ? e.trim() : null;
};
const isLabelId = (id: string) => /label$/.test(id);
const rowOf = (id: string) => id.replace(/\.[^.]*$/, "");

const unquote = (s: string): string => {
  try {
    return JSON.parse(s) as string;
  } catch {
    return s.slice(1, -1);
  }
};

function* strings(o: unknown): Generator<string> {
  if (typeof o === "string") yield o;
  else if (o && typeof o === "object") for (const v of Object.values(o)) yield* strings(v);
}

const STR = String.raw`"(?:[^"\\]|\\.)*"`;
/** Every wallet label in the data Claude was given. */
export function labelsIn(input: unknown): RunLabel[] {
  const out = new Map<string, RunLabel>();
  const put = (path: string, label: string, address: string | null) => {
    if (!label.trim()) return;
    const short = shortIn(label) ?? (address ? shortOf(address) : null);
    const k = `${path}\u0000${label}`;
    if (!out.get(k)?.short) out.set(k, { path, label, short });
  };
  for (const s of strings(input)) {
    if (!s.includes("label")) continue;
    // Evidence lines: `nansen.….address_label` = "…" (the row's address on its own line, if given).
    const addresses = new Map<string, string>();
    for (const m of s.matchAll(new RegExp(String.raw`\`(nansen\.[^\`]*\.(?:address|wallet|trader_address))\` = (${STR})`, "g"))) addresses.set(rowOf(m[1]), unquote(m[2]));
    for (const m of s.matchAll(new RegExp(String.raw`\`(nansen\.[^\`]*label)\` = (${STR})`, "g"))) put(rowOf(m[1]), unquote(m[2]), addresses.get(rowOf(m[1])) ?? null);
    // An answer as Nansen sent it (before 2026-12-23), and citations quoted back in a retry.
    for (const m of s.matchAll(new RegExp(String.raw`"(?:address|trader_address|wallet)"\s*:\s*(${STR})\s*,\s*"(?:address_label|trader_address_label|label)"\s*:\s*(${STR})`, "g"))) put("", unquote(m[2]), unquote(m[1]));
    for (const m of s.matchAll(new RegExp(String.raw`"id"\s*:\s*"(nansen\.[^"]*label)"\s*,\s*"value"\s*:\s*(${STR})`, "g"))) put(rowOf(m[1]), unquote(m[2]), null);
  }
  return [...out.values()];
}

type Cite = { id: string; value?: string; cited?: string; stored?: unknown };
type Decision = Omit<SelectRunRecord["decision"], "claims" | "citations" | "citationCheck"> & {
  claims?: Array<{ claim: string; citations: Cite[] }>;
  citations?: Cite[];
  citationCheck?: { attempts: Array<{ failures: Array<{ kind: string; detail: string }> }> };
};

/** The labels a run cites (always in its record). */
function citedLabels(d: Decision): RunLabel[] {
  const all = [...(d.citations ?? []), ...(d.claims ?? []).flatMap((c) => c.citations ?? [])].filter((c) => isLabelId(c.id));
  return all.flatMap((c) => [c.stored, c.cited, c.value]).flatMap((v, i) => (typeof v === "string" && v ? [{ path: rowOf(all[Math.floor(i / 3)].id), label: v, short: shortIn(v) }] : []));
}

/**
 * Pure: `text` with every wallet label as a short address. `own` are the run's labels, `rows`
 * the evidence rows the claim cites (they tell which "High Balance" is meant), `others` the
 * names seen in other runs, for a name this run's own data no longer has.
 */
export function redactText(text: string, own: RunLabel[], o: { rows?: Set<string>; others?: RunLabel[]; symbols?: Set<string> } = {}): string {
  if (!text) return text;
  let t = text;
  // Whole labels, as Nansen wrote them.
  for (const l of [...own].sort((a, b) => b.label.length - a.label.length)) if (nameOf(l.label) && t.includes(l.label.trim())) t = t.split(l.label.trim()).join(shown(l.short));
  const names = (ls: RunLabel[], single: boolean) => {
    const by = new Map<string, RunLabel[]>();
    for (const l of ls) {
      const n = nameOf(l.label);
      for (const k of new Set([n, entityOf(n)])) {
        if (!k || k.length < 4 || o.symbols?.has(k)) continue;
        // One plain word: a lower-case one may be an ordinary word ("profit"); from another run, too little to go on.
        if (!/[\s.]/.test(k) && (/^\p{Ll}/u.test(k) || (!single && k !== entityOf(n)))) continue;
        by.set(k, [...(by.get(k) ?? []), l]);
      }
    }
    return [...by].sort((a, b) => b[0].length - a[0].length);
  };
  const which = (ls: RunLabel[], single = true) => {
    const cited = ls.filter((l) => l.path && o.rows?.has(l.path));
    const shorts = [...new Set((cited.length ? cited : ls).map((l) => l.short))];
    return shorts.length <= (single ? 3 : 1) && shorts.every(Boolean) ? shorts.map(shown).join(", ") : REMOVED;
  };
  const apply = (ls: RunLabel[], single: boolean) => {
    for (const [name, group] of names(ls, single)) {
      if (!t.includes(name.slice(0, 4))) continue;
      const n = escRe(name);
      const B = String.raw`(?<![\p{L}\p{N}_])`;
      const E = String.raw`(?![\p{L}\p{N}_])`;
      // With its address beside it, that address is kept.
      t = t.replace(new RegExp(String.raw`${B}(?:[\p{Extended_Pictographic}\u200b\s]+)?${n}\s*\[(${SHORT})\]`, "gu"), (_, a: string) => shown(a));
      const bare = GROUP_NAMES.has(name) ? String.raw`(?<=labell?ed (?:as )?(?:an? )?)${n}` : `${B}${n}`;
      t = t.replace(new RegExp(`${bare}${E}`, "gu"), () => which(group, single));
    }
  };
  apply(own, true);
  apply(o.others ?? [], false);
  // Any other "Some Label [0x12ab34]", and an address in brackets on its own.
  t = t.replace(new RegExp(String.raw`(?:(?:[A-Z][\p{L}\p{N}$./&'-]*|\d+|on|by|of)\s+)*\[(${SHORT})\]`, "gu"), (_, a: string) => shown(a));
  // "labelled as a top RAY leaderboard trader": Nansen's "Top 100 on … Leaderboard", said in words.
  const board = own.filter((l) => /^Top \d+ on .* Leaderboard$/.test(nameOf(l.label)) && (!o.rows?.size || o.rows.has(l.path)));
  t = t.replace(/(?:labell?ed (?:as )?)?(?:an? )?top (?:\d+ )?(?:on )?[\w$]+ leaderboard (?:trader|wallet)s?/gi, () => (board.length ? which(board) : REMOVED));
  // The same without "top": "a RAY leaderboard wallet", "a wallet on the RAY leaderboard" (2026-12-31). Only for a
  // token of this run: "the Smart Money leaderboard" is Nansen's product, not a wallet's label.
  const boardOf = (l: RunLabel) => nameOf(l.label).match(/^Top \d+ on (.*) Leaderboard$/)?.[1];
  for (const sym of new Set([...own.flatMap((l) => boardOf(l) ?? []), ...(o.symbols ?? [])])) {
    const wallets = board.filter((l) => boardOf(l)?.toLowerCase() === sym.toLowerCase());
    const re = new RegExp(String.raw`(?<![\p{L}\p{N}_])(?:labell?ed (?:as )?)?(?:(?:on|from) )?(?:(?:an?|the) )?(?:top[- ]?(?:\d+ )?(?:on )?(?:the )?)?\$?${escRe(sym)}(?:'s)? leaderboard(?:[- ](?:trader|wallet|holder|account|address)(?:e?s)?)?(?![\p{L}\p{N}_])`, "giu");
    t = t.replace(re, () => (wallets.length ? which(wallets) : REMOVED));
  }
  // With no token named: "several leaderboard wallets bought" (2027-01-01) → "several wallets bought".
  const WHO = "(?:trader|wallet|holder|account|address)(?:e?s)?";
  const PRODUCT = String.raw`(?<!(?:Money|PnL)[- ])`;
  t = t.replace(new RegExp(String.raw`(?<![\p{L}\p{N}_])${PRODUCT}(?:top[- ])?leaderboard[- ](?=${WHO}(?![\p{L}\p{N}_]))`, "giu"), "");
  t = t.replace(new RegExp(String.raw`(?<![\p{L}\p{N}_])(${WHO}) (?:on|from|in) (?:the|its|a) leaderboard(?![\p{L}\p{N}_])`, "giu"), "$1");
  // "a wallet labeled 0x12ab34…" reads as "a wallet 0x12ab34…".
  return t.replace(new RegExp(String.raw`labell?ed (?:as )?(?:an? )?(?=(?:${SHORT})…)`, "g"), "");
}

/** Pure: a run as the public sees it. */
export function publicRun(r: SelectRunRecord, labels: RunLabel[], others: RunLabel[] = []): SelectRunRecord {
  const d = r.decision as unknown as Decision;
  const own = [...labels, ...citedLabels(d ?? ({} as Decision))];
  const symbols = new Set((r.candidates ?? []).map((c) => c.symbol ?? "").filter(Boolean));
  const red = (t: string, rows?: Set<string>) => redactText(t, own, { rows, others, symbols });
  const out = { ...r } as SelectRunRecord;
  if (d) {
    const value = <T extends Cite>(c: T): T => {
      if (!isLabelId(c.id)) return c;
      const short = [c.stored, c.cited, c.value].map((v) => (typeof v === "string" ? shortIn(v) : null)).find(Boolean) ?? own.find((l) => l.path === rowOf(c.id) && l.short)?.short ?? null;
      return { ...c, ...(c.value !== undefined ? { value: shown(short) } : {}), ...(c.cited !== undefined ? { cited: shown(short) } : {}), ...(c.stored ? { stored: shown(short) } : {}) };
    };
    let reason = d.reason ?? "";
    const claims = d.claims?.map((c) => {
      const claim = red(c.claim, new Set((c.citations ?? []).map((x) => rowOf(x.id))));
      if (claim !== c.claim) reason = reason.split(c.claim).join(claim);
      return { ...c, claim, citations: (c.citations ?? []).map(value) };
    });
    reason = red(reason);
    out.decision = {
      ...d,
      reason,
      ...(claims ? { claims } : {}),
      ...(d.citations ? { citations: d.citations.map(value) } : {}),
      ...(d.citationCheck ? { citationCheck: { ...d.citationCheck, attempts: d.citationCheck.attempts.map((a) => ({ ...a, failures: a.failures.map((f) => ({ ...f, detail: red(f.detail) })) })) } } : {}),
      // Claude's raw answer repeats the claims, labels included.
      ...(d.llm ? { llm: { ...d.llm, output: undefined } } : {}),
    } as unknown as SelectRunRecord["decision"];
    if (r.notes) out.notes = r.notes.map((n) => (n.startsWith("no buy: ") ? `no buy: ${reason.slice(0, 200)}` : n));
  }
  if (r.smartMoney) {
    const { trackedBuys: _trades, ...rest } = r.smartMoney;
    out.smartMoney = rest as typeof r.smartMoney;
  }
  return out;
}

let known: Map<string, RunLabel[]> | null = null;
/** Checked runs, by id and record kind (the long-kept lists hold a shorter record). */
const done = new Map<string, { n: number; out: SelectRunRecord }>();
export function resetLabelsForTest(): void {
  known = null;
  done.clear();
}

/** A run's labels: kept ones, else read once from the data Claude was given. */
async function labelsFor(runs: SelectRunRecord[]): Promise<Map<string, RunLabel[]>> {
  if (!known) known = new Map(Object.entries(await state.hashGetAll<RunLabel[]>(LABELS_KEY)));
  const todo = runs.filter((r) => r.decision?.llm && !known!.has(r.id));
  for (let i = 0; i < todo.length; i += 10)
    await Promise.all(
      todo.slice(i, i + 10).map(async (r) => {
        const raw = await state.getString(`trading:llm:${r.id}`);
        // A run just made may be listed before its data is stored: look again next time.
        if (!raw && Date.now() - Date.parse(r.at) < 600_000) return;
        let input: unknown = raw;
        try {
          input = raw ? (JSON.parse(raw) as { input?: unknown }).input : null;
        } catch {
          /* read the labels from the text as it is */
        }
        const ls = labelsIn(input);
        known!.set(r.id, ls);
        if (ls.length) await state.hashSet(LABELS_KEY, r.id, ls);
      })
    );
  return known;
}

/** The select runs as the public sees them. Throws rather than return a run it could not check. */
export async function publicRuns(runs: SelectRunRecord[]): Promise<SelectRunRecord[]> {
  const byRun = await labelsFor(runs);
  const n = byRun.size;
  const names = new Map<string, RunLabel>();
  for (const ls of byRun.values()) for (const l of ls) names.set(`${nameOf(l.label)}\u0000${l.short}`, { path: "", label: l.label, short: l.short });
  const others = [...names.values()].filter((l) => !GROUP_NAMES.has(nameOf(l.label)));
  return runs.map((r) => {
    if (!r.decision?.llm && !r.decision?.claims?.length && !r.smartMoney) return r;
    // A run is checked again only when the known names grew.
    const key = `${r.id}|${r.trending !== undefined}|${r.notes?.length ?? 0}`;
    const have = done.get(key);
    if (have?.n === n) return have.out;
    const out = publicRun(r, byRun.get(r.id) ?? [], r.decision?.llm ? others : []);
    done.set(key, { n, out });
    return out;
  });
}
