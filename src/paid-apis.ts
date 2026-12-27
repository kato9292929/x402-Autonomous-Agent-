/**
 * Every API this agent actually paid for, from its own records — the
 * "Paid APIs" list on aa.x402jp.com (GET /api/paid-apis).
 *
 * One row per endpoint (host + method + path) paid within the window, with the
 * chain it settled on, the latest amount, how often it is bought, the latest
 * content verdict, and the latest settlement tx. Nothing is listed that was not
 * paid: a row exists only because a tx does. Rows are marked as ours (the
 * x402jp.com stack and its Vercel apps) or third-party, so the list cannot be
 * read as external demand where it is not.
 *
 * Sources: the daily runs (Mode B/D), the daily Seller Probe–driven purchase,
 * the weekly external probe, the weekly catalyst / EDINET sweeps, and the
 * Autonomous Trading's research purchases (src/trading, from the same wallet).
 */
import type { RunLog } from "./types";
import type { SpBuyRun } from "./spbuy/run";
import type { ProbeRunSummary } from "./store/probe-store";
import type { SweepSummary } from "./store/sweep-summary";
import type { EndpointConfig } from "./config";
import type { EventRunRecord } from "./store/event-store";
import { OWN_HOST } from "./spbuy/select";

export type PaidPath = "daily-own" | "daily-external" | "weekly-probe" | "weekly-sweep" | "event-research";

export interface PaidApi {
  /** Who runs it (short name). */
  operator: string;
  host: string;
  method: string;
  path: string;
  /** Category where known (Seller Probe / x402 Endpoint). */
  category: string | null;
  /** What it returns, in a few words (the seller's description or our product name). */
  label: string | null;
  chain: "base" | "solana" | "other";
  /** Latest amount paid, USDC. */
  priceUsd: number;
  /** Which of the agent's jobs buys it. */
  via: PaidPath;
  ours: boolean;
  /** Days (or weeks, for weekly paths) in the window with a payment. */
  paidCount: number;
  /** Sum of every payment to it in the window, USDC. */
  spentUsd: number;
  lastPaidAt: string;
  lastTx: string;
  /** Latest content verdict: true = had content / as described, false = not, null = not judged. */
  contentOk: boolean | null;
  /** For sweeps: payments in the latest sweep (one per company). */
  sweepCount?: number;
  /** Bought by a schedule that is stopped: its figures are the last days it ran. */
  stopped?: boolean;
}

const chainOf = (network: string | null | undefined, tx?: string): PaidApi["chain"] => {
  const n = String(network ?? "").toLowerCase();
  if (n.startsWith("eip155:8453") || n === "base") return "base";
  if (n.startsWith("solana")) return "solana";
  if (!n && tx) return tx.startsWith("0x") ? "base" : "solana";
  return "other";
};

const shortName = (operator: string) =>
  operator.split(/ — | – | - |: |, | \| | \(/)[0].replace(/\s+x402$/i, "").trim() || operator;
/** The part after the family name: "OSD Alpha — US Portfolio (current 10)" → "US Portfolio (current 10)". */
const productLabel = (product: string) => {
  const m = product.split(/ — | – /);
  return (m.length > 1 ? m.slice(1).join(" — ") : product).replace(/\s*\((Solana|Base)\)$/, "");
};
/** First sentence of a description, short enough for one line. */
const firstLine = (d: string | null | undefined) => {
  if (!d) return null;
  const t = d.split(/(?<=[.。])\s|\n/)[0].trim();
  return t.length > 80 ? t.slice(0, 77) + "…" : t;
};

const parse = (url: string) => {
  try {
    const u = new URL(url.includes("://") ? url : `https://${url}`);
    return { host: u.hostname.replace(/^www\./, ""), path: u.pathname };
  } catch {
    return { host: url, path: "" };
  }
};

const isOurs = (host: string) => OWN_HOST.test(host);

/** Operator names for hosts the trading research buys from (its records carry the host only). */
const HOST_OPERATOR: Record<string, string> = { "pro-api.coingecko.com": "CoinGecko", "api.coingecko.com": "CoinGecko", "api.nansen.ai": "Nansen" };

/**
 * One operator per host: rows found by different routes (the catalog's product name, a trading
 * key's host) can name the same seller differently ("Nansen", "nansen.ai"). The host's name in
 * HOST_OPERATOR wins, else a name that is not a host name, else the first.
 */
export function oneOperatorPerHost<T extends { operator: string; host?: string | null; ours: boolean }>(rows: T[]): T[] {
  const names = new Map<string, string[]>();
  const key = (r: T) => (r.host ? `${r.ours ? 1 : 0}|${r.host}` : null);
  for (const r of rows) {
    const k = key(r);
    if (k) names.set(k, [...(names.get(k) ?? []), r.operator]);
  }
  return rows.map((r) => {
    const k = key(r);
    if (!k) return r;
    const ns = names.get(k)!;
    const name = HOST_OPERATOR[r.host!] ?? ns.find((n) => !/^[\w-]+(\.[\w-]+)+$/.test(n)) ?? ns[0];
    return name === r.operator ? r : { ...r, operator: name };
  });
}

/** What a trading research key buys, in a few words. */
const RESEARCH_LABEL: Record<string, string> = {
  trending: "Trending pools — Autonomous Trading",
  token_info: "Token info and top pools, one call per candidate token — Autonomous Trading",
  token_price: "Token prices — Autonomous Trading",
  stocks: "Tokenized stock prices — Autonomous Trading",
};

const B58 = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const HEX = "0x[0-9a-fA-F]{40}";
const ADDR_SEGMENT = new RegExp(`^(?:${B58}|${HEX})(?:(?:,|%2C)(?:${B58}|${HEX}))*$`, "i");

/** One row per route: path segments that are token addresses (Base or Solana, or a comma list) become {address}. */
export const foldAddresses = (path: string) =>
  path
    .split("/")
    .map((seg) => (ADDR_SEGMENT.test(seg) ? "{address}" : seg))
    .join("/");

export interface PaidInput {
  runs: RunLog[];
  spbuyRuns: SpBuyRun[];
  probeRuns: ProbeRunSummary[];
  sweeps: SweepSummary[];
  endpoints: EndpointConfig[];
  probeNames: Record<string, string>;
  probeHosts: Record<string, string>;
  osdBase: string;
  now?: Date;
  days?: number;
  eventRuns?: EventRunRecord[];
}

export function buildPaidApis(input: PaidInput): { since: string; apis: PaidApi[] } {
  const now = input.now ?? new Date();
  const days = input.days ?? 7;
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const byKey = new Map<string, PaidApi & { _days: Set<string> }>();
  const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
  const day = (at: string) => new Date(Date.parse(at) + 9 * 3_600_000).toISOString().slice(0, 10);

  const add = (r: Omit<PaidApi, "paidCount" | "spentUsd"> & { at: string; amountUsd?: number }) => {
    if (r.at < since) return;
    const key = `${r.host}|${r.method}|${r.path}`;
    const cur = byKey.get(key);
    if (!cur) {
      const { at, amountUsd, ...rest } = r;
      byKey.set(key, { ...rest, paidCount: 1, spentUsd: round6(amountUsd ?? r.priceUsd), _days: new Set([day(at)]) });
      return;
    }
    cur.spentUsd = round6(cur.spentUsd + (r.amountUsd ?? r.priceUsd));
    cur._days.add(day(r.at));
    cur.paidCount = cur._days.size;
    if (r.at >= cur.lastPaidAt) {
      Object.assign(cur, { priceUsd: r.priceUsd, lastPaidAt: r.at, lastTx: r.lastTx, contentOk: r.contentOk, chain: r.chain, label: r.label ?? cur.label });
    }
  };

  // Daily runs: the agent's configured endpoints (Mode B/D).
  const cfg = new Map(input.endpoints.map((e) => [e.url, e]));
  for (const run of input.runs) {
    for (const x of run.results) {
      if (!x.txHash) continue;
      const { host, path } = parse(x.endpoint);
      const ep = cfg.get(x.endpoint);
      add({
        operator: shortName(x.product.replace(/\s*\((Solana|Base)\)$/, "")),
        host,
        method: ep?.method ?? "GET",
        path,
        category: null,
        label: productLabel(x.product),
        chain: chainOf(x.settledNetwork, x.txHash),
        priceUsd: x.costUsdc,
        via: isOurs(host) ? "daily-own" : "daily-external",
        ours: isOurs(host),
        lastPaidAt: run.timestamp,
        lastTx: x.txHash,
        contentOk: x.status === "degraded" ? false : x.content ? x.content.ok : null,
        at: run.timestamp,
      });
    }
  }

  // Daily Seller Probe–driven purchase (third parties).
  for (const run of input.spbuyRuns) {
    for (const r of run.records) {
      if (!r.tx) continue;
      const { host, path } = parse(r.url);
      add({
        operator: shortName(r.operator),
        host,
        method: r.request?.method ?? "GET",
        path,
        category: r.category,
        label: firstLine(r.description),
        chain: chainOf(r.network, r.tx),
        priceUsd: r.amount_usd ?? r.quoted_usd ?? r.price_usd,
        via: "daily-external",
        ours: isOurs(host),
        lastPaidAt: r.at,
        lastTx: r.tx,
        contentOk: r.verdict === "as_described" ? true : r.verdict === "not_as_described" ? false : null,
        at: r.at,
      });
    }
  }

  // Weekly external probe.
  for (const run of input.probeRuns) {
    if (run.mode !== "sweep") continue;
    for (const r of run.records) {
      if (r.outcome !== "paid" || !r.txHash) continue;
      const host = parse(input.probeHosts[r.target] ?? r.target).host;
      add({
        operator: input.probeNames[r.target] ?? r.target,
        host,
        method: r.method,
        path: r.path.split("?")[0],
        category: null,
        label: null,
        chain: chainOf(r.chain, r.txHash),
        priceUsd: r.actualUsdc ?? r.quotedUsdc ?? 0,
        via: "weekly-probe",
        ours: isOurs(host),
        lastPaidAt: r.at,
        lastTx: r.txHash,
        contentOk: null,
        at: r.at,
      });
    }
  }

  // Autonomous Trading's research (src/trading): what each trigger bought, from the same wallet.
  for (const run of input.eventRuns ?? []) {
    for (const b of run.research?.bought ?? []) {
      if (!b.tx) continue;
      add({
        operator: HOST_OPERATOR[b.host] ?? shortName(b.host.replace(/^(api|pro-api|www)\./, "")),
        host: b.host,
        method: b.method,
        // One row per route: token addresses in the path and the token in the key are folded.
        path: foldAddresses(b.path),
        category: b.key.split(":")[0],
        label: RESEARCH_LABEL[b.key.split(":")[0]] ?? null,
        chain: chainOf(b.network, b.tx),
        priceUsd: b.amountUsd ?? b.quotedUsd ?? 0,
        via: "event-research",
        ours: isOurs(b.host),
        lastPaidAt: run.at,
        lastTx: b.tx,
        contentOk: b.verdict === "as_described" ? true : b.verdict === "not_as_described" ? false : null,
        at: run.at,
      });
    }
  }

  // Weekly sweeps of our own osd surfaces: one row per surface.
  const osdHost = parse(input.osdBase).host;
  for (const s of input.sweeps) {
    if (!s.sampleTx || !s.settlements) continue;
    const path = s.endpoint ?? (s.surface === "catalyst" ? "/api/catalyst/{ticker}" : `/api/${s.surface}/{code}`);
    const c = s.content;
    add({
      operator: "Onchain Stock Data",
      host: osdHost,
      method: "GET",
      path,
      category: s.surface === "edinet" ? "EDINET" : "catalyst",
      label: s.surface === "edinet" ? "EDINET filings per company (weekly, ~200 companies)" : "Dated catalyst per company (weekly, ~200 companies)",
      chain: "solana",
      priceUsd: s.unitUsd ?? s.totalUsdc / s.settlements,
      via: "weekly-sweep",
      ours: true,
      lastPaidAt: s.at,
      lastTx: s.sampleTx,
      contentOk: c ? c.missing === 0 : null,
      sweepCount: s.settlements,
      amountUsd: s.totalUsdc,
      at: s.at,
    });
  }

  const apis = oneOperatorPerHost([...byKey.values()].map(({ _days, ...a }) => a))
    .sort((a, b) => Number(a.ours) - Number(b.ours) || a.operator.localeCompare(b.operator) || a.path.localeCompare(b.path));
  return { since, apis };
}

/**
 * The list for the page. While the scheduled purchases are stopped
 * (scheduled-buys.ts), their rows are the last `days` days they ran, marked
 * `stopped`, so the record stays on show; the trading's rows are the last `days`
 * days as always. `totals` is what was really paid in the last `days` days,
 * whichever job paid it, so a stopped row is never counted as current spending.
 */
export function buildPaidList(
  input: PaidInput,
  stoppedAt: string | null
): { since: string; apis: PaidApi[]; totals: { thirdUsd: number; oursUsd: number } } {
  const current = buildPaidApis(input);
  const sum = (ours: boolean) => Math.round(current.apis.filter((a) => a.ours === ours).reduce((x, a) => x + a.spentUsd, 0) * 1e6) / 1e6;
  const totals = { thirdUsd: sum(false), oursUsd: sum(true) };
  if (!stoppedAt) return { ...current, totals };
  const trading = buildPaidApis({ ...input, runs: [], spbuyRuns: [], probeRuns: [], sweeps: [] });
  const frozen = buildPaidApis({ ...input, eventRuns: [], now: new Date(stoppedAt) });
  const key = (a: PaidApi) => `${a.host}|${a.method}|${a.path}`;
  const live = new Set(trading.apis.map(key));
  const apis = oneOperatorPerHost([...trading.apis, ...frozen.apis.filter((a) => !live.has(key(a))).map((a) => ({ ...a, stopped: true }))])
    .sort((a, b) => Number(a.ours) - Number(b.ours) || a.operator.localeCompare(b.operator) || a.path.localeCompare(b.path));
  return { since: current.since, apis, totals };
}
