/**
 * The daily Seller Probe–driven purchase of external x402 endpoints.
 *
 * Runs with the 06:00 JST daily run, after the agent's own purchases. Each run:
 *   1. picks the day's targets afresh from Seller Probe's per-endpoint verdicts
 *      (select.ts);
 *   2. for each, rebuilds the exact request Seller Probe bought with (method,
 *      URL with its query, body; idempotency keys and nonces made fresh);
 *   3. sends it unpaid first and pays only if that answers 402, offers a leg
 *      the agent can pay at ≤ $0.01, and its payTo is not ours;
 *   4. pays with the existing x402 client, within $0.01 a call and the daily
 *      budget (SP_BUY_DAILY_USD, default $0.30);
 *   5. checks the body with Seller Probe's five content checks (judge.ts) and
 *      records the result in Seller Probe's own record shape, so it can be
 *      handed back later.
 * An endpoint whose bodies keep failing the checks is cooled down with the
 * existing Mode B cooldown (3 days, then a probe every 3 days).
 */
import * as fs from "fs";
import * as path from "path";
import { buildProbeClient, type ProbeClient } from "../probe/client";
import { readWeekSpend, recordWeekSpend } from "../probe/budget";
import { upstashCommand, upstashConfigured } from "../store/upstash-rest";
import { decideCall, loadCooldown, nextState, saveCooldown } from "../modes/fallback-cooldown";
import type { Check } from "./judge";
import { buyTarget, rebuildRequest } from "./buy";
import { findSettlement as findSettlementOnChain } from "./settle-search";
import {
  loadSources,
  OWN_PAYTO,
  PAYABLE_NETWORKS,
  PER_CALL_CAP_USD,
  selectTargets,
  type CuratedItem,
  type CatalogEntry,
  type Refusal,
  type Target,
} from "./select";

export const DAILY_CAP_USD = () => {
  const v = Number(process.env.SP_BUY_DAILY_USD);
  return Number.isFinite(v) && v >= 0 ? v : 0.3;
};
export const spBuyEnabled = () => process.env.SP_BUY_ENABLED !== "false";

/** Seller Probe's verdicts, as its judge names them; the subset this path can reach. */
export type Verdict =
  | "as_described"
  | "not_as_described"
  | "input_mismatch"
  | "paid_then_rejected"
  | "paid_not_delivered"
  | "not_settled"
  | "delivered_unconfirmed"
  | "not_bought";

export const VERDICT_LABELS: Record<Verdict, string> = {
  as_described: "納品・説明どおり",
  not_as_described: "納品・説明と違う",
  input_mismatch: "支払いなしで 402 が返らない(払わず)",
  paid_then_rejected: "受け付けない要求で先に決済した",
  paid_not_delivered: "送金したが届かなかった",
  not_settled: "送金されず届かなかった",
  delivered_unconfirmed: "届いた・送金は確認中",
  not_bought: "買わなかった",
};

/** One purchase, in the shape of Seller Probe's curated record (plus why it was picked). */
export interface SpBuyRecord {
  at: string;
  /** seller-probe-daily = the 06:00 purchase; event-research = Autonomous Trading (src/trading). */
  path: "seller-probe-daily" | "event-research" | "trending-select";
  curated_id: string;
  operator: string;
  host: string;
  url: string;
  category: string;
  /** The seller's description of the endpoint (curated.json). */
  description?: string | null;
  price_usd: number;
  /** Why it was chosen. */
  selection: Target["reason"];
  request: { method: string; url: string; body: unknown; values: Array<{ in: string; name: string; value: unknown; from: string }>; headers?: Record<string, string> };
  http_status: number | null;
  /** The cheapest leg the unpaid 402 offered that the agent can pay. */
  quoted_usd: number | null;
  tx: string | null;
  /** "header" when the seller's settlement header named it; "onchain_search" when it was found on chain. */
  tx_source: "header" | "onchain_search" | null;
  network: string | null;
  amount_usd: number | null;
  response_sha256: string | null;
  response_bytes: number | null;
  /** First 300 characters of the body (for the card), and 500 when a check failed. */
  summary: string | null;
  body_head: string | null;
  checks: Check[] | null;
  /** When the paid call did not answer 200: the 402's error field and the body's first 300 characters. */
  error_body: string | null;
  /**
   * What we signed, kept when the transfer was not found during the run, so a
   * later run can look for it (settle-search.ts). Not secret: the Base nonce is
   * an idempotency value, the Solana signatures are public once landed.
   */
  payment_ref?: import("./settle-search").SentPayment | null;
  verdict: Verdict;
  verdict_reason: string;
  /** Seller Probe said 説明どおり; this purchase did not get that. */
  disagrees: boolean;
  latency_ms: number;
}

export interface SpBuyRun {
  at: string;
  date: string;
  dryRun: boolean;
  source: { curatedGeneratedAt: string | null; items: number };
  dailyCapUsd: number;
  spentUsd: number;
  targets: number;
  records: SpBuyRecord[];
  refused: Refusal[];
  /** Targets not called today: cooled down or over the day's budget. */
  notCalled: Array<{ id: string; host: string; url: string; reason: string }>;
  /** Delivered calls whose transfer was not found during the run (quoted amounts). */
  pendingUsd?: number;
  /** Earlier records whose transfer this run found on chain. */
  reconciled?: Reconciliation[];
}

/** A transfer found after its run, laid over that run's record when runs are read. */
export interface Reconciliation {
  date: string;
  url: string;
  at: string;
  tx: string;
  network: string;
  amountUsd: number;
}

export { rebuildRequest, verdictOf } from "./buy";

const jstDate = (d = new Date()) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);

// ── storage ───────────────────────────────────────────────────────────────────

const KEY = "spbuy_runs";
const localFile = () => path.join(process.cwd(), "data", "spbuy", "runs.jsonl");

export async function saveSpBuyRun(run: SpBuyRun): Promise<void> {
  if (upstashConfigured()) {
    try {
      await upstashCommand(["LPUSH", KEY, JSON.stringify(run)]);
      await upstashCommand(["LTRIM", KEY, 0, 59]);
    } catch (err) {
      console.warn(`[SP-BUY] save failed: ${String(err)}`);
    }
  }
  try {
    fs.mkdirSync(path.dirname(localFile()), { recursive: true });
    fs.appendFileSync(localFile(), JSON.stringify(run) + "\n");
  } catch {
    /* best effort */
  }
}

const RECON_KEY = "spbuy_reconciled";
const reconFile = () => path.join(process.cwd(), "data", "spbuy", "reconciled.jsonl");

export async function saveReconciliations(list: Reconciliation[]): Promise<void> {
  if (!list.length) return;
  if (upstashConfigured()) {
    try {
      await upstashCommand(["LPUSH", RECON_KEY, ...list.map((r) => JSON.stringify(r))]);
      await upstashCommand(["LTRIM", RECON_KEY, 0, 999]);
    } catch (err) {
      console.warn(`[SP-BUY] reconciliation save failed: ${String(err)}`);
    }
  }
  try {
    fs.mkdirSync(path.dirname(reconFile()), { recursive: true });
    fs.appendFileSync(reconFile(), list.map((r) => JSON.stringify(r)).join("\n") + "\n");
  } catch {
    /* best effort */
  }
}

export async function loadReconciliations(): Promise<Reconciliation[]> {
  if (upstashConfigured()) {
    try {
      const raw = await upstashCommand<string[]>(["LRANGE", RECON_KEY, 0, 999]);
      if (Array.isArray(raw)) return raw.map((x) => JSON.parse(x) as Reconciliation);
    } catch (err) {
      console.warn(`[SP-BUY] reconciliation load failed: ${String(err)}`);
    }
  }
  try {
    return fs.readFileSync(reconFile(), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Reconciliation);
  } catch {
    return [];
  }
}

/**
 * Looks again for the transfers of earlier delivered-but-unconfirmed calls
 * (the last `days` runs) and stores what it finds. Runs at the start of each run.
 */
export async function reconcilePending(
  runs: SpBuyRun[],
  known: Reconciliation[],
  find: typeof findSettlementOnChain,
  fetchImpl?: typeof fetch
): Promise<Reconciliation[]> {
  const done = new Set(known.map((r) => `${r.date}|${r.url}`));
  const out: Reconciliation[] = [];
  for (const run of runs) {
    for (const r of run.records) {
      if (r.tx || r.verdict !== "delivered_unconfirmed" || !r.payment_ref) continue;
      if (done.has(`${run.date}|${r.url}`)) continue;
      const found = await find(r.payment_ref, { fetchImpl, tries: 1, since: new Date(r.at) }).catch(() => null);
      if (found) {
        out.push({ date: run.date, url: r.url, at: r.at, tx: found.tx, network: r.network ?? (r.payment_ref.chain === "base" ? "eip155:8453" : "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), amountUsd: r.quoted_usd ?? r.price_usd });
      }
    }
  }
  return out;
}

export async function loadSpBuyRuns(limit = 14): Promise<SpBuyRun[]> {
  if (upstashConfigured()) {
    try {
      const raw = await upstashCommand<string[]>(["LRANGE", KEY, 0, limit - 1]);
      if (Array.isArray(raw)) return raw.map((x) => JSON.parse(x) as SpBuyRun);
    } catch (err) {
      console.warn(`[SP-BUY] load failed: ${String(err)}`);
    }
  }
  try {
    return fs.readFileSync(localFile(), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SpBuyRun).reverse().slice(0, limit);
  } catch {
    return [];
  }
}

// ── run ───────────────────────────────────────────────────────────────────────

export interface SpBuyOptions {
  /** Select and send unpaid requests only; nothing is paid or saved. */
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  client?: ProbeClient | null;
  sources?: { items: CuratedItem[]; generatedAt: string | null; catalog: Map<string, CatalogEntry | null> };
  /** Already spent today (JST); read from the store otherwise. */
  spentToday?: number;
  write?: boolean;
  now?: Date;
  /** Looks for a payment on chain when no settlement header came back (settle-search.ts). */
  findSettlement?: typeof findSettlementOnChain;
}

export async function runSpBuy(opts: SpBuyOptions = {}): Promise<SpBuyRun> {
  const now = opts.now ?? new Date();
  const date = jstDate(now);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const write = opts.write !== false && !opts.dryRun;
  const cap = DAILY_CAP_USD();
  const src = opts.sources ?? (await loadSources(fetchImpl));
  const { targets, refused } = selectTargets(src.items, src.catalog, { today: now });
  const run: SpBuyRun = {
    at: now.toISOString(),
    date,
    dryRun: !!opts.dryRun,
    source: { curatedGeneratedAt: src.generatedAt, items: src.items.length },
    dailyCapUsd: cap,
    spentUsd: 0,
    targets: targets.length,
    records: [],
    refused,
    notCalled: [],
  };
  console.log(`[SP-BUY] ${date}: ${targets.length} targets from ${src.items.length} Seller Probe items (${refused.length} refused), budget $${cap}`);

  // Earlier delivered-but-unconfirmed calls: look for their transfers again.
  if (write) {
    try {
      const found = await reconcilePending(await loadSpBuyRuns(3), await loadReconciliations(), opts.findSettlement ?? findSettlementOnChain, fetchImpl);
      await saveReconciliations(found);
      run.reconciled = found;
      if (found.length) console.log(`[SP-BUY] found ${found.length} earlier transfers on chain`);
    } catch (err) {
      console.warn(`[SP-BUY] reconcile failed: ${String(err)}`);
    }
  }

  let spent = opts.spentToday ?? (write ? await readWeekSpend("spbuy", date) : 0);
  let preferNet: string | undefined;
  const client =
    opts.client !== undefined
      ? opts.client
      : opts.dryRun
        ? null
        : buildProbeClient(
            { run: 0, week: 0 },
            { allow: (price) => price <= PER_CALL_CAP_USD && spent + price <= cap + 1e-9, prefer: () => preferNet }
          );
  if (!client && !opts.dryRun) {
    console.warn("[SP-BUY] no paying client (Circle Base wallet not configured) — nothing bought");
  }

  for (const t of targets) {
    const cdId = `spbuy:${t.id}`;
    const cd = await loadCooldown(cdId);
    const plan = decideCall(cd, date);
    if (!plan.call) {
      run.notCalled.push({ id: t.id, host: t.host, url: t.url, reason: `cooldown: ${cd.consecutiveFallback}日続けて中身の確認に外れた${cd.lastReason ? ` — ${cd.lastReason}` : ""}` });
      continue;
    }
    if (spent + t.priceUsd > cap + 1e-9) {
      run.notCalled.push({ id: t.id, host: t.host, url: t.url, reason: `1日の予算 $${cap} に届くため今日は買わない` });
      continue;
    }
    const req = rebuildRequest(t);
    const r = await buyTarget(t, req, {
      client,
      fetchImpl,
      dryRun: opts.dryRun,
      path: "seller-probe-daily",
      prefer: (net) => { preferNet = net; },
      findSettlement: opts.findSettlement ?? findSettlementOnChain,
    });
    const rec = r.record;
    if (opts.dryRun && r.quotedUsd !== null) spent += r.quotedUsd; // so the budget cut shows in a dry run too
    if (r.paidUsd) {
      spent += r.paidUsd;
      run.spentUsd += r.paidUsd;
      if (write) await recordWeekSpend("spbuy", r.paidUsd, { target: t.host, path: new URL(t.url).pathname }, date);
    } else if (r.pendingUsd) {
      // Delivered and signed for: counted against the day's budget as pending.
      spent += r.pendingUsd;
      run.pendingUsd = (run.pendingUsd ?? 0) + r.pendingUsd;
    }
    run.records.push(rec);
    // Refused before payment, or not paid (dry run / no client): no cooldown change.
    if (r.quotedUsd === null || opts.dryRun || !client) continue;
    const v = { verdict: rec.verdict, reason: rec.verdict_reason };
    const base = rec;
    console.log(`[SP-BUY] ${t.host} ${new URL(t.url).pathname} → ${v.verdict}${rec.tx ? ` tx ${rec.tx}` : ""} ${rec.amount_usd ?? ""}`);

    // Fold into the cooldown: content counts as live; a paid body without it as a fallback day.
    if (write) {
      const contentOk = !!base.checks && !base.checks.some((c) => c.result === "fail");
      const outcome =
        v.verdict === "as_described" || (v.verdict === "delivered_unconfirmed" && contentOk)
          ? "live"
          : v.verdict === "not_as_described" || v.verdict === "delivered_unconfirmed"
            ? "fallback"
            : "error";
      const ns = nextState(cd, date, outcome, plan.probe);
      if (outcome === "fallback") ns.lastReason = v.reason.slice(0, 160);
      await saveCooldown(ns);
    }
  }

  if (write) await saveSpBuyRun(run);
  const ok = run.records.filter((r) => r.verdict === "as_described").length;
  const paid = run.records.filter((r) => r.tx).length;
  console.log(`[SP-BUY] done — ${paid} paid, ${ok} as described, $${run.spentUsd.toFixed(4)} (cap $${cap})`);
  return run;
}
