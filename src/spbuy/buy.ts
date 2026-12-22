/**
 * Buying one Seller Probe–verified endpoint: the unpaid request (402), the
 * payment, the settlement, and Seller Probe's five content checks.
 *
 * Shared by the daily 06:00 purchase (run.ts) and the event-driven agent on
 * Autonomous Trading (src/trading). Nothing here touches the filesystem or a store,
 * so it runs in both: the caller owns the budget, the cooldown and where the
 * record is kept. (Moved out of run.ts on 2026-12-02 without changing what it
 * does.)
 */
import { randomUUID, createHash } from "crypto";
import { x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { x402HTTPClient } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";
import { priceOf, isSignableLeg } from "../payment-guard";
import type { ProbeClient } from "../probe/types";
import { contentChecks, outputFromPaymentRequired } from "./judge";
import { sentPaymentFromHeader, type findSettlement as FindSettlement } from "./settle-search";
import { OWN_PAYTO, PAYABLE_NETWORKS, PER_CALL_CAP_USD, type Target } from "./select";
import type { SpBuyRecord, Verdict } from "./run";

const FRESH = /idempot|request_?key|nonce|request_?id|client_?ref/i;

/** Seller Probe's request, with idempotency keys and nonces made fresh. */
export function rebuildRequest(t: Target): SpBuyRecord["request"] {
  const values = (t.request.values ?? []).map((v) => ({ ...v }));
  const url = new URL(t.request.url);
  for (const [k] of url.searchParams) {
    if (FRESH.test(k)) {
      const v = `aa-${randomUUID()}`;
      url.searchParams.set(k, v);
      values.push({ in: "query", name: k, value: v, from: "fresh per request" });
    }
  }
  let body: unknown = t.request.body ?? null;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const b = { ...(body as Record<string, unknown>) };
    for (const k of Object.keys(b))
      if (FRESH.test(k)) {
        b[k] = `aa-${randomUUID()}`;
        values.push({ in: "body", name: k, value: b[k], from: "fresh per request" });
      }
    body = b;
  }
  return { method: t.request.method.toUpperCase(), url: url.toString(), body, values, ...(t.request.headers ? { headers: { ...t.request.headers } } : {}) };
}

/** Headers a request may carry: only these, so no key can ride along whatever a target says. */
const SENDABLE_HEADERS = /^(x-payer-address)$/i;

export const requestInit = (req: SpBuyRecord["request"]): RequestInit => {
  const extra = Object.fromEntries(Object.entries(req.headers ?? {}).filter(([k]) => SENDABLE_HEADERS.test(k)));
  const hasBody = req.body !== null && req.body !== undefined && req.method !== "GET" && req.method !== "HEAD";
  const headers = { ...(hasBody ? { "Content-Type": "application/json" } : {}), ...extra };
  return {
    method: req.method,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(hasBody ? { body: JSON.stringify(req.body) } : {}),
  };
};

const reader = new x402HTTPClient(new x402Client());

export type Preflight =
  | { ok: true; quoted: number; network: string; output: ReturnType<typeof outputFromPaymentRequired> }
  | { ok: false; status: number | null; verdict: Verdict; reason: string };

/** The unpaid answer to the request: 402 and what it offers, or why not to pay. */
/** Waits between tries of the unpaid request when the seller answers 5xx (replaced in tests). */
export const PREFLIGHT_RETRY = { tries: 3, waitMs: 1_500 };

export async function preflight(req: SpBuyRecord["request"], t: Target, fetchImpl: typeof fetch): Promise<Preflight> {
  let res: Response;
  let text = "";
  // The unpaid request costs nothing, so a seller's transient 5xx is tried again
  // (CoinGecko's x402 answered 502 to about one call in six on 2026-12-10), and so is
  // a 2xx: CoinGecko's x402 answered 200 instead of 402 to the scheduled Solana select
  // twice on 2026-12-12 while every other unpaid call that night got 402.
  const again = (st: number) => st >= 500 || (st >= 200 && st < 300);
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetchImpl(req.url, { ...requestInit(req), signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      return { ok: false, status: null, verdict: "not_bought", reason: `支払いなしの要求が失敗: ${String(err).slice(0, 120)}` };
    }
    text = await res.text().catch(() => "");
    if (!again(res.status) || attempt >= PREFLIGHT_RETRY.tries) break;
    await new Promise((r) => setTimeout(r, PREFLIGHT_RETRY.waitMs * attempt));
  }
  if (res.status >= 500) {
    // The seller failed, not our input: not bought, and not counted as a mismatch.
    return { ok: false, status: res.status, verdict: "not_bought", reason: `seller answered HTTP ${res.status} to the unpaid request ${PREFLIGHT_RETRY.tries} times — 払わない` };
  }
  if (res.status >= 200 && res.status < 300) {
    // Still no 402 after the tries: not paid, and kept as a mismatch, with what came back.
    const ct = res.headers.get("content-type") ?? "no content-type";
    return { ok: false, status: res.status, verdict: "input_mismatch", reason: `HTTP ${res.status} on ${req.method}, not 402, ${PREFLIGHT_RETRY.tries} times (last: ${text.length} bytes, ${ct}) — 払わない` };
  }
  if (res.status !== 402) {
    return { ok: false, status: res.status, verdict: "input_mismatch", reason: `HTTP ${res.status} on ${req.method}, not 402 — 払わない` };
  }
  let doc: any;
  try {
    doc = reader.getPaymentRequiredResponse((n) => res.headers.get(n), text ? JSON.parse(text) : undefined);
  } catch {
    try {
      doc = JSON.parse(text);
    } catch {
      return { ok: false, status: 402, verdict: "not_bought", reason: "402 を読めない" };
    }
  }
  const accepts: PaymentRequirements[] = doc?.accepts ?? [];
  const own = accepts.find((a) => OWN_PAYTO.has(String((a as any).payTo ?? "").toLowerCase()));
  if (own && !t.allowOwnPayTo) return { ok: false, status: 402, verdict: "not_bought", reason: "受取先が自社(payTo)" };
  const legs = accepts
    .filter((a) => PAYABLE_NETWORKS.has(String((a as any).network)) && isSignableLeg(a) && (a as any).scheme === "exact")
    .map((a) => ({ network: String((a as any).network), price: priceOf(a) }))
    .filter((l): l is { network: string; price: number } => l.price !== undefined && l.price > 0);
  if (!legs.length) return { ok: false, status: 402, verdict: "not_bought", reason: "払えるネットワークの提示がない" };
  // Prefer the network Seller Probe settled on; else the cheapest.
  const same = legs.filter((l) => l.network === t.network);
  const leg = (same.length ? same : legs).sort((a, b) => a.price - b.price)[0];
  const cap = t.maxPriceUsd ?? PER_CALL_CAP_USD;
  if (leg.price > cap + 1e-9) {
    return { ok: false, status: 402, verdict: "not_bought", reason: `提示額 $${leg.price} が上限 $${cap} を超える` };
  }
  return { ok: true, quoted: leg.price, network: leg.network, output: outputFromPaymentRequired(doc) };
}

/** Seller Probe's verdict for a paid call, from what came back. */
export function verdictOf(a: { status: number; tx: string | null; bodyLength: number; checks: import("./judge").Check[] | null; error?: string }): {
  verdict: Verdict;
  reason: string;
} {
  if (a.tx) {
    if (a.status === 200 && a.bodyLength > 0) {
      const failed = (a.checks ?? []).filter((c) => c.result === "fail");
      return failed.length
        ? { verdict: "not_as_described", reason: failed.map((c) => `${c.name}: ${c.detail}`).join(" / ") }
        : { verdict: "as_described", reason: "all checks passed or not applicable" };
    }
    return a.status >= 400 && a.status < 500 && a.status !== 402
      ? { verdict: "paid_then_rejected", reason: `transfer, then HTTP ${a.status}` }
      : { verdict: "paid_not_delivered", reason: a.status ? `transfer, then HTTP ${a.status}` : `transfer, then ${a.error ?? "no response"}` };
  }
  // Delivered, but the transfer was not found yet: some sellers answer before
  // their settlement lands. A later run looks for it again (reconcilePending).
  if (a.status === 200 && a.bodyLength > 0) {
    return { verdict: "delivered_unconfirmed", reason: "200 with a body; transfer not found yet" };
  }
  return { verdict: "not_settled", reason: a.status ? `no transfer; HTTP ${a.status}` : `no transfer; ${a.error ?? "no response"}` };
}

/** A record with nothing filled in yet: what was chosen and the request that will be sent. */
export function blankRecord(t: Target, req: SpBuyRecord["request"], path: SpBuyRecord["path"]): Omit<SpBuyRecord, "verdict" | "verdict_reason" | "disagrees"> {
  return {
    at: new Date().toISOString(),
    path,
    curated_id: t.id,
    operator: t.operator,
    host: t.host,
    url: t.url,
    category: t.category,
    description: t.description,
    price_usd: t.priceUsd,
    selection: t.reason,
    request: req,
    http_status: null,
    quoted_usd: null,
    tx: null,
    tx_source: null,
    network: null,
    amount_usd: null,
    response_sha256: null,
    response_bytes: null,
    summary: null,
    body_head: null,
    checks: null,
    error_body: null,
    latency_ms: 0,
  };
}

export interface BuyOptions {
  client: ProbeClient | null;
  fetchImpl: typeof fetch;
  dryRun?: boolean;
  /** Record `path`: which job bought it. */
  path: SpBuyRecord["path"];
  /** Called with the network about to be paid, before paying (the client's preferred leg). */
  prefer?: (network: string) => void;
  /** Looks for a payment on chain when no settlement header came back. */
  findSettlement: typeof FindSettlement;
}

export interface BuyResult {
  record: SpBuyRecord;
  /** Settled and found: counts against the budget. */
  paidUsd: number;
  /** Delivered and signed for, transfer not yet found: counts against the budget as pending. */
  pendingUsd: number;
  /** The quote from the 402, when one was read (also set for a dry run). */
  quotedUsd: number | null;
  /** The body as received, when the call answered 200 with one. */
  body: Buffer | null;
}

/**
 * Preflight, pay once, judge. Budget, cooldown and storage stay with the caller.
 * A dry run stops after the 402 is read.
 */
export async function buyTarget(t: Target, req: SpBuyRecord["request"], opts: BuyOptions): Promise<BuyResult> {
  const started = Date.now();
  const base = blankRecord(t, req, opts.path);
  const done = (r: Omit<SpBuyRecord, "verdict" | "verdict_reason" | "disagrees">, verdict: Verdict, reason: string, disagrees: boolean) => ({
    ...r,
    verdict,
    verdict_reason: reason,
    disagrees,
    latency_ms: Date.now() - started,
  });
  const pf = await preflight(req, t, opts.fetchImpl);
  if (!pf.ok) {
    return {
      record: done({ ...base, http_status: pf.status }, pf.verdict, pf.reason, pf.verdict === "input_mismatch"),
      paidUsd: 0, pendingUsd: 0, quotedUsd: null, body: null,
    };
  }
  base.quoted_usd = pf.quoted;
  if (opts.dryRun || !opts.client) {
    return {
      record: done({ ...base, http_status: 402, network: pf.network }, "not_bought", opts.dryRun ? "dry run: 402 を確認、払っていない" : "支払いクライアントなし", false),
      paidUsd: 0, pendingUsd: 0, quotedUsd: pf.quoted, body: null,
    };
  }

  // Pay once, on the network Seller Probe settled on when offered.
  opts.prefer?.(pf.network);
  const client = opts.client;
  let status = 0;
  let body = Buffer.alloc(0);
  let ct: string | null = null;
  let error: string | undefined;
  try {
    const res = await client.fetch(req.url, requestInit(req));
    status = res.status;
    ct = res.headers.get("content-type");
    body = Buffer.from(await res.arrayBuffer());
    if (status !== 200) {
      let x402Error = "";
      const pr = res.headers.get("PAYMENT-REQUIRED");
      if (pr) {
        try {
          x402Error = String(JSON.parse(Buffer.from(pr, "base64").toString("utf8")).error ?? "");
        } catch {
          /* unreadable */
        }
      }
      const text = body.toString("utf8").replace(/\s+/g, " ").trim().slice(0, 300);
      base.error_body = [x402Error && `402 error: ${x402Error}`, text].filter(Boolean).join(" | ") || null;
    }
    const h = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    if (h) {
      try {
        const s = decodePaymentResponseHeader(h);
        base.tx = s.transaction ?? null;
        base.tx_source = base.tx ? "header" : null;
        base.network = s.network ? String(s.network) : pf.network;
        const amt = (s as { amount?: string }).amount;
        base.amount_usd = amt !== undefined ? Number(BigInt(amt)) / 1e6 : pf.quoted;
      } catch {
        base.network = pf.network;
        base.amount_usd = pf.quoted;
      }
    }
  } catch (err) {
    error = String(err instanceof Error ? err.message : err).slice(0, 200);
  }
  // No settlement header: look for what we signed on chain, as Seller Probe does.
  if (!base.tx) {
    const sent = sentPaymentFromHeader(client.lastPaymentHeader?.() ?? null, client.solanaAddress);
    const found = sent ? await opts.findSettlement(sent, { fetchImpl: opts.fetchImpl, since: new Date(started) }) : null;
    if (found) {
      base.tx = found.tx;
      base.tx_source = found.source;
      base.network = pf.network;
      base.amount_usd = pf.quoted;
    } else if (sent) {
      base.payment_ref = sent;
      base.network = pf.network;
    }
  }
  base.http_status = status || null;
  let paidUsd = 0;
  let pendingUsd = 0;
  if (base.tx) paidUsd = base.amount_usd ?? pf.quoted;
  else if (status === 200 && body.length && base.payment_ref) pendingUsd = pf.quoted;
  if (status === 200 && body.length) {
    base.checks = contentChecks({
      body,
      contentType: ct,
      description: t.description,
      output: pf.output,
      values: req.values.map((v) => ({ name: v.name, value: v.value })),
      now: new Date(),
    });
    base.response_sha256 = createHash("sha256").update(body).digest("hex");
    base.response_bytes = body.length;
    base.summary = body.toString("utf8").slice(0, 300);
    if (base.checks.some((c) => c.result === "fail")) base.body_head = body.toString("utf8").slice(0, 500);
  }
  const v = verdictOf({ status, tx: base.tx, bodyLength: body.length, checks: base.checks, error });
  if (base.error_body) v.reason += ` — ${base.error_body.slice(0, 160)}`;
  if (base.tx_source === "onchain_search") v.reason += " (settlement header missing; transfer found on chain)";
  return {
    record: done(base, v.verdict, v.reason, v.verdict !== "as_described"),
    paidUsd,
    pendingUsd,
    quotedUsd: pf.quoted,
    body: status === 200 && body.length ? body : null,
  };
}
