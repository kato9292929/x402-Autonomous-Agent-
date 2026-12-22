/**
 * Trusted sellers (config/trusted-sellers.json): large sellers AA buys from
 * over x402 without Seller Probe's verdict, by the owner's decision of
 * 2026-12-16 (CoinGecko, Nansen). Every other seller still needs Seller
 * Probe's verdict (src/spbuy/select.ts).
 *
 * What does not change for a trusted seller: the payee (payTo) and the price
 * are read from each 402 response; a 402 asking more than the seller's
 * maxUsdPerCall is not paid; the paying client signs only within that cap; the
 * purchase is recorded with Seller Probe's five content checks. The record's
 * selection says why it was bought: 判定の根拠：許可リスト.
 */
import * as fs from "fs";
import * as path from "path";
import type { Target } from "../spbuy/select";

export interface TrustedSeller {
  name: string;
  host: string;
  maxUsdPerCall: number;
  description: string | null;
  /** Least time between two purchases from this seller (Nansen: 5 a second, 60 a minute per IP; a purchase is two requests). */
  minIntervalMs?: number;
  /** Our own seller (EDINET402): its payee is our own address. */
  own?: boolean;
}

export const TRUSTED_FILE = path.join(process.cwd(), "config", "trusted-sellers.json");
export const TRUSTED_REASON = "判定の根拠：許可リスト";

let cache: { at: number; list: TrustedSeller[] } | null = null;
let override: TrustedSeller[] | null = null;
export function setTrustedForTest(list: TrustedSeller[] | null): void {
  override = list;
  cache = null;
}

/** The allowlist, read from config/trusted-sellers.json (re-read at most once a minute). */
export function trustedSellers(): TrustedSeller[] {
  if (override) return override;
  if (cache && Date.now() - cache.at < 60_000) return cache.list;
  let list: TrustedSeller[] = [];
  try {
    const j = JSON.parse(fs.readFileSync(TRUSTED_FILE, "utf8")) as { sellers?: unknown[] };
    list = (j.sellers ?? [])
      .map((s: any) => ({
        name: String(s?.name ?? ""),
        host: String(s?.host ?? "").toLowerCase(),
        maxUsdPerCall: Number(s?.maxUsdPerCall),
        description: s?.description ? String(s.description) : null,
        ...(Number(s?.minIntervalMs) > 0 ? { minIntervalMs: Number(s.minIntervalMs) } : {}),
        ...(s?.own === true ? { own: true } : {}),
      }))
      .filter((s) => s.name && /^[a-z0-9.-]+$/.test(s.host) && Number.isFinite(s.maxUsdPerCall) && s.maxUsdPerCall > 0);
  } catch (e) {
    console.warn(`[TRADING] ${TRUSTED_FILE}: ${String(e instanceof Error ? e.message : e)} — no trusted sellers`);
  }
  cache = { at: Date.now(), list };
  return list;
}

export const trustedSeller = (host: string): TrustedSeller | null => trustedSellers().find((s) => s.host === host.toLowerCase()) ?? null;

/** The highest per-call price any trusted seller may charge (the paying clients' ceiling). */
export const maxTrustedPerCallUsd = (floor = 0.01) => Math.max(floor, ...trustedSellers().map((s) => s.maxUsdPerCall));

/**
 * A purchase from a trusted seller, built without Seller Probe: the request as
 * given, paid on `network`, at most the seller's maxUsdPerCall.
 */
export function trustedTarget(
  seller: TrustedSeller,
  o: { key: string; method: "GET" | "POST"; url: string; body?: unknown; headers?: Record<string, string>; network: string; priceUsd: number; description?: string | null }
): Target {
  const u = new URL(o.url);
  return {
    id: `trusted:${seller.host}:${u.pathname}`,
    operator: seller.name,
    operatorKey: `trusted:${seller.host}`,
    host: seller.host,
    url: u.origin + u.pathname,
    description: o.description ?? seller.description,
    category: "data",
    priceUsd: o.priceUsd,
    network: o.network,
    maxPriceUsd: seller.maxUsdPerCall,
    ...(seller.own ? { allowOwnPayTo: true } : {}),
    request: {
      method: o.method,
      url: o.url,
      ...(u.search ? { query: Object.fromEntries(u.searchParams) } : {}),
      body: o.body ?? null,
      // Nansen requests: values are left empty so the content check does not look for the inputs in aggregated answers.
      values: [],
      ...(o.headers ? { headers: o.headers } : {}),
    } as Target["request"],
    reason: { probeDate: "-", probeVerdict: TRUSTED_REASON, probeTx: null, listed: "config/trusted-sellers.json" },
  };
}
