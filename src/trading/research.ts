/**
 * Research for one trigger: buy market data over x402, the way the 06:00
 * purchase buys it.
 *
 *   - Candidates are Seller Probe's "as described" endpoints, chosen by the
 *     same selectTargets (src/spbuy/select.ts), then narrowed to the routes
 *     that inform a WETH/USDC decision (RESEARCH below).
 *   - Each request is Seller Probe's own, with only the asset pointed at WETH
 *     on Base; the changed inputs go into `values`, so the content check looks
 *     for them in the answer as it does for Seller Probe's.
 *   - Paid with buyTarget (src/spbuy/buy.ts) through the shared Base paying
 *     client (src/probe/evm-client.ts) from AA's existing x402 wallet; judged
 *     with Seller Probe's five checks.
 */
import { selectTargets, type CatalogEntry, type CuratedItem, type Target } from "../spbuy/select";
import { buyTarget, rebuildRequest } from "../spbuy/buy";
import type { SpBuyRecord } from "../spbuy/run";
import { findSettlement } from "../spbuy/settle-search";
import type { ProbeClient } from "../probe/types";
import { WETH } from "./config";
import { trustedSeller } from "./trusted";

export type ResearchKey = "pools" | "token" | "price" | "funding" | "news";

interface Spec {
  key: ResearchKey;
  match: (t: Target) => boolean;
  /** Query parameters to set (asset pointed at WETH on Base). */
  query?: Record<string, string>;
  /** Body fields to set. */
  body?: Record<string, unknown>;
  /** Replace the path (the asset is in the path). */
  path?: (p: string) => string;
}

const pathOf = (u: string) => {
  try {
    return new URL(u).pathname;
  } catch {
    return "";
  }
};

/** What the agent looks at for a WETH/USDC call, in order of use. */
export const RESEARCH: Spec[] = [
  {
    key: "pools",
    match: (t) => t.host === "pro-api.coingecko.com" && pathOf(t.url).endsWith("/onchain/search/pools"),
    query: { query: "weth", network: "base" },
  },
  {
    key: "token",
    match: (t) => t.host === "pro-api.coingecko.com" && /\/onchain\/networks\/[^/]+\/tokens\/0x[0-9a-f]{40}$/i.test(pathOf(t.url)),
    path: (p) => p.replace(/\/onchain\/networks\/[^/]+\/tokens\/0x[0-9a-fA-F]{40}$/, `/onchain/networks/base/tokens/${WETH.toLowerCase()}`),
  },
  {
    key: "price",
    match: (t) => t.host === "x402engine.app" && pathOf(t.url) === "/api/crypto/price",
  },
  {
    key: "funding",
    match: (t) => t.host === "agent402.tools" && pathOf(t.url) === "/api/perp-funding",
    body: { coin: "ETH" },
  },
  {
    key: "news",
    match: (t) =>
      (t.host === "api.exa.ai" && pathOf(t.url) === "/search") ||
      (t.host === "x402.ottoai.services" && pathOf(t.url) === "/crypto-news"),
    body: { query: "Ethereum ETH price news", numResults: 5 },
  },
];

/** Seller Probe's request with the asset pointed at WETH on Base; changed inputs recorded in `values`. */
export function pointAtWeth(t: Target, spec: Spec): Target {
  const req = { ...t.request, values: [...(t.request.values ?? [])] };
  const setValue = (where: string, name: string, value: unknown) => {
    req.values = req.values.filter((v) => !(v.in === where && v.name === name));
    req.values.push({ in: where, name, value, from: "event research: WETH on Base" });
  };
  const url = new URL(req.url);
  if (spec.path) url.pathname = spec.path(url.pathname);
  for (const [k, v] of Object.entries(spec.query ?? {})) {
    url.searchParams.set(k, v);
    setValue("query", k, v);
  }
  req.url = url.toString();
  if (spec.query) req.query = Object.fromEntries(url.searchParams);
  if (spec.body && req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    const b = { ...(req.body as Record<string, unknown>) };
    for (const [k, v] of Object.entries(spec.body)) {
      if (!(k in b)) continue; // only inputs the seller already takes
      b[k] = v;
      setValue("body", k, v);
    }
    req.body = b;
  }
  return { ...t, url: url.origin + url.pathname, request: req };
}

/** The day's research candidates: selectTargets, then the routes in RESEARCH (one per key). */
export function researchTargets(
  items: CuratedItem[],
  catalog: Map<string, CatalogEntry | null>,
  now: Date
): { targets: Array<{ key: ResearchKey; target: Target }>; considered: number } {
  const { targets } = selectTargets(items, catalog, { today: now });
  const out: Array<{ key: ResearchKey; target: Target }> = [];
  for (const spec of RESEARCH) {
    const t = targets.find((x) => spec.match(x));
    if (t) out.push({ key: spec.key, target: pointAtWeth(t, spec) });
  }
  return { targets: out, considered: targets.length };
}

/** Wait before buying again after a 5xx with no transfer (replaced in tests). */
export const RETRY_PAID_5XX_MS = { ms: 2_000 };

/** Last purchase start per host, for a trusted seller's minIntervalMs (Nansen's per-IP rate limit). */
const lastAt = new Map<string, number>();
export const SELLER_PACING = { enabled: true };
async function pace(host: string): Promise<void> {
  const s = trustedSeller(host);
  if (!SELLER_PACING.enabled || !s?.minIntervalMs) return;
  const wait = (lastAt.get(host) ?? 0) + s.minIntervalMs - Date.now();
  if (wait > 0) await new Promise((z) => setTimeout(z, wait));
  lastAt.set(host, Date.now());
}

/**
 * Whether a purchase's answer can be used. Seller Probe's checks must pass;
 * for a trusted seller a delivered JSON answer is used even when a check
 * fails (its schema is the seller's own, and the checks are recorded either way).
 */
export function usable(b: Pick<Bought, "record" | "json">): boolean {
  if (b.json === undefined || b.json === null) return false;
  if (b.record.verdict === "as_described") return true;
  return !!trustedSeller(b.record.host) && b.record.http_status === 200 && ["not_as_described", "delivered_unconfirmed"].includes(b.record.verdict);
}

export interface Bought {
  key: string;
  record: SpBuyRecord;
  /** Parsed JSON of a delivered body, when it is JSON. */
  json: unknown;
  /** The delivered body as text, unedited (what Claude reads). */
  body: string | null;
}

export interface ResearchResult {
  bought: Bought[];
  spentUsd: number;
  pendingUsd: number;
  /** Candidates not bought, and why (budget). */
  skipped: Array<{ key: string; host: string; reason: string }>;
}

/**
 * Buy each candidate once, within the per-trigger and daily data budgets.
 * The client's own policy enforces the same caps on the price it signs.
 */
export async function research(
  list: Array<{ key: string; target: Target }>,
  o: {
    client: ProbeClient | null;
    fetchImpl?: typeof fetch;
    perTriggerUsd: number;
    dailyLeftUsd: number;
    /** Stop after the 402 (no payment): dry run of the data purchase itself. */
    dryRun?: boolean;
    find?: typeof findSettlement;
    /** Record path (which job bought it). */
    path?: SpBuyRecord["path"];
  }
): Promise<ResearchResult> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const res: ResearchResult = { bought: [], spentUsd: 0, pendingUsd: 0, skipped: [] };
  for (const { key, target } of list) {
    const used = res.spentUsd + res.pendingUsd;
    if (used + target.priceUsd > o.perTriggerUsd + 1e-9) {
      res.skipped.push({ key, host: target.host, reason: `per-trigger data budget $${o.perTriggerUsd}` });
      continue;
    }
    if (used + target.priceUsd > o.dailyLeftUsd + 1e-9) {
      res.skipped.push({ key, host: target.host, reason: `daily data budget (left $${o.dailyLeftUsd.toFixed(3)})` });
      continue;
    }
    const buyOnce = async () => {
      await pace(target.host);
      o.client?.setCallCap?.(target.maxPriceUsd ?? 0.01);
      return buyTarget(target, rebuildRequest(target), {
        client: o.client,
        fetchImpl,
        dryRun: o.dryRun,
        path: o.path ?? "event-research",
        findSettlement: o.find ?? findSettlement,
      });
    };
    let r = await buyOnce();
    // The paid request answered 5xx and no transfer was found on chain ("not
    // settled", no body): it is bought once more. CoinGecko answered token info
    // this way several times on 2026-12-10/11. A delivered or paid answer is
    // never retried. If the first signed payment still settled later, the most
    // this could pay twice is one call's price (CoinGecko: $0.005).
    const s = r.record.http_status ?? 0;
    if (r.record.verdict === "not_settled" && !r.record.tx && r.paidUsd === 0 && r.pendingUsd === 0 && !r.body && s >= 500 && s < 600) {
      await new Promise((z) => setTimeout(z, RETRY_PAID_5XX_MS.ms));
      const again = await buyOnce();
      again.record.verdict_reason = `${again.record.verdict_reason} (second try; the first answered HTTP ${s} with no transfer)`;
      r = again;
    }
    res.spentUsd += r.paidUsd;
    res.pendingUsd += r.pendingUsd;
    const body = r.body ? r.body.toString("utf8") : null;
    let json: unknown = undefined;
    if (r.body) {
      try {
        json = JSON.parse(r.body.toString("utf8"));
      } catch {
        json = undefined;
      }
    }
    res.bought.push({ key, record: r.record, json, body });
  }
  return res;
}
