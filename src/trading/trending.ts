/**
 * V2 (2026-12-06): what to trade comes from CoinGecko's Base trending pools.
 *
 *   1. The trending list and token info are bought over x402 from CoinGecko,
 *      chosen through Seller Probe: the request is Seller Probe's own CoinGecko
 *      onchain request (judged "as described"), pointed at another path of the
 *      same API. Without that verdict nothing is bought.
 *   2. The pools are filtered in code (filterPools): Base, quote USDC or WETH,
 *      liquidity, 24h volume, pool age, community "suspicious" reports.
 *   3. Each survivor, in trending order, is checked for being sellable
 *      (sellability): a Uniswap quote buying it for $5, then a quote selling
 *      what that buys back to USDC; the round trip may lose at most 3%, the
 *      routing must be CLASSIC and the route may report no transfer fee.
 */
import type { CatalogEntry, CuratedItem, Target } from "../spbuy/select";
import { selectTargets } from "../spbuy/select";
import { USDC, WETH, type Settings } from "./config";
import * as uni from "./uniswap";
import { toUnits } from "./swap";

const COINGECKO = "pro-api.coingecko.com";
const ONCHAIN_TOKEN = /\/onchain\/networks\/[^/]+\/tokens\/0x[0-9a-f]{40}$/i;
const API_ROOT = "/api/v3/x402/onchain";

export const TRENDING_QUERY = { duration: "1h", include: "base_token,quote_token,dex", include_gt_community_data: "true" };

const pathOf = (u: string) => {
  try {
    return new URL(u).pathname;
  } catch {
    return "";
  }
};

/**
 * Seller Probe's CoinGecko onchain token endpoint, if today's selection has it
 * (as described, fresh, payable, listed). The trending and token-info requests
 * are built from it.
 */
export function coingeckoBase(items: CuratedItem[], catalog: Map<string, CatalogEntry | null>, now: Date): Target | null {
  const { targets, refused } = selectTargets(items, catalog, { today: now });
  const isToken = (host: string, url: string) => host === COINGECKO && ONCHAIN_TOKEN.test(pathOf(url));
  const t = targets.find((x) => isToken(x.host, x.url));
  if (t) return t;
  // The per-operator limit of the 06:00 selection does not apply here: the
  // endpoint passed every other condition when it is refused only for that.
  const capped = refused.find((r) => isToken(r.host, r.url) && /同じ事業者の上限/.test(r.reason));
  if (!capped) return null;
  const again = selectTargets(items.filter((i) => i.id === capped.id), catalog, { today: now });
  return again.targets[0] ?? null;
}

function pointAt(base: Target, path: string, query: Record<string, string>, extra: Array<{ in: string; name: string; value: unknown }>, key: string): Target {
  const url = new URL(base.request.url);
  url.pathname = path;
  url.search = "";
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const values = [
    ...Object.entries(query).map(([name, value]) => ({ in: "query", name, value, from: `trending select: ${key}` })),
    ...extra.map((v) => ({ ...v, from: `trending select: ${key}` })),
  ];
  return {
    ...base,
    url: url.origin + url.pathname,
    request: { method: "GET", url: url.toString(), query: Object.fromEntries(url.searchParams), body: null, values },
  };
}

/** GET …/onchain/networks/base/trending_pools?duration=1h&include=…&include_gt_community_data=true */
export function trendingTarget(base: Target): Target {
  return pointAt(base, `${API_ROOT}/networks/base/trending_pools`, TRENDING_QUERY, [], "trending pools");
}

/** GET …/onchain/networks/base/tokens/{address}?include=top_pools */
export function tokenInfoTarget(base: Target, address: string): Target {
  return pointAt(base, `${API_ROOT}/networks/base/tokens/${address.toLowerCase()}`, { include: "top_pools" }, [{ in: "path", name: "address", value: address.toLowerCase() }], "token info");
}

export interface TokenRef {
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  coingeckoId?: string | null;
}

export interface TrendingPool {
  rank: number;
  address: string;
  name: string | null;
  network: string | null;
  dex: string | null;
  base: TokenRef;
  quote: TokenRef;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  createdAt: string | null;
  ageH: number | null;
  susReports: number | null;
  sentimentUp: number | null;
  sentimentDown: number | null;
  priceUsd: number | null;
  priceChangePct: Record<string, number | null>;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  tx24h: { buys: number | null; sells: number | null } | null;
  /** The pool's entry as CoinGecko sent it (what Claude reads). */
  raw: unknown;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const idAddr = (id: unknown) => {
  const s = String(id ?? "").toLowerCase();
  const i = s.lastIndexOf("_");
  return { network: i > 0 ? s.slice(0, i) : null, address: i >= 0 ? s.slice(i + 1) : s };
};

/** The trending_pools JSON:API body → pools in CoinGecko's order. */
export function parseTrending(json: unknown, now: Date = new Date()): TrendingPool[] {
  const j = json as { data?: any[]; included?: any[] } | null;
  if (!j || !Array.isArray(j.data)) return [];
  const inc = new Map((j.included ?? []).map((x: any) => [String(x?.id ?? "").toLowerCase(), x]));
  const token = (rel: any): TokenRef => {
    const id = String(rel?.data?.id ?? "").toLowerCase();
    const a = inc.get(id)?.attributes ?? {};
    return { address: String(a.address ?? idAddr(id).address).toLowerCase(), symbol: a.symbol ?? null, name: a.name ?? null, decimals: num(a.decimals), coingeckoId: a.coingecko_coin_id ?? null };
  };
  return j.data.map((p: any, i: number) => {
    const a = p?.attributes ?? {};
    const r = p?.relationships ?? {};
    const created = typeof a.pool_created_at === "string" ? a.pool_created_at : null;
    const ageMs = created ? now.getTime() - Date.parse(created) : NaN;
    const pc = a.price_change_percentage ?? {};
    return {
      rank: i + 1,
      address: String(a.address ?? idAddr(p?.id).address).toLowerCase(),
      name: a.name ?? null,
      network: idAddr(p?.id).network,
      dex: r.dex?.data?.id ?? null,
      base: token(r.base_token),
      quote: token(r.quote_token),
      reserveUsd: num(a.reserve_in_usd),
      volume24hUsd: num(a.volume_usd?.h24),
      createdAt: created,
      ageH: Number.isFinite(ageMs) ? ageMs / 3_600_000 : null,
      susReports: num(a.community_sus_report),
      sentimentUp: num(a.sentiment_vote_positive_percentage),
      sentimentDown: num(a.sentiment_vote_negative_percentage),
      priceUsd: num(a.base_token_price_usd),
      priceChangePct: Object.fromEntries(["m5", "h1", "h6", "h24"].map((k) => [k, num(pc[k])])),
      fdvUsd: num(a.fdv_usd),
      marketCapUsd: num(a.market_cap_usd),
      tx24h: a.transactions?.h24 ? { buys: num(a.transactions.h24.buys), sells: num(a.transactions.h24.sells) } : null,
      raw: p,
    };
  });
}

/** The conditions, in the order they are reported. */
export const FILTERS = [
  "network",
  "dex",
  "restricted_token",
  "quote_token",
  "token_is_usdc_or_weth",
  "liquidity",
  "volume_24h",
  "pool_age",
  "suspicious_reports",
  "duplicate_token",
  "already_held",
  "blocked",
] as const;
export type FilterName = (typeof FILTERS)[number];

export interface FilterResult {
  passed: TrendingPool[];
  dropped: Array<{ rank: number; pool: string; token: string; symbol: string | null; reasons: FilterName[]; detail: string[] }>;
  /** Pools failing each condition (one pool can fail several). */
  counts: Record<FilterName, number>;
}

const QUOTES = new Set([USDC.toLowerCase(), WETH.toLowerCase()]);

/**
 * Pure: apply the code filters. Every condition is evaluated, so the counts are complete.
 * Suspicious reports count per token: a report on any of its pools drops all of them.
 * A duplicate is a token already passed in a higher-ranked pool (a pool dropped for a
 * pool-level reason, such as its quote token, does not hide the token's other pools).
 */
export function filterPools(
  pools: TrendingPool[],
  f: Settings["filters"],
  o: { held?: Set<string>; blocked?: Set<string> } = {}
): FilterResult {
  const counts = Object.fromEntries(FILTERS.map((k) => [k, 0])) as Record<FilterName, number>;
  const res: FilterResult = { passed: [], dropped: [], counts };
  const passedTokens = new Set<string>();
  const reported = new Set(pools.filter((p) => p.susReports !== null && p.susReports > f.maxSusReports).map((p) => p.base.address));
  for (const p of pools) {
    const why: FilterName[] = [];
    const detail: string[] = [];
    const fail = (k: FilterName, d: string) => {
      why.push(k);
      detail.push(d);
      counts[k]++;
    };
    const t = p.base.address;
    if (p.network !== "base") fail("network", `network ${p.network ?? "?"}`);
    // The swap goes through Uniswap's Trading API, which routes only through Uniswap pools.
    if (!p.dex || !f.dexes.includes(p.dex.toLowerCase())) fail("dex", `dex ${p.dex ?? "?"} (the swap routes only through ${f.dexes.join(", ")})`);
    const ident = `${p.base.coingeckoId ?? ""} ${p.base.name ?? ""}`;
    if (f.excludeTokens && f.excludeTokens.test(ident)) fail("restricted_token", `excluded token (${p.base.coingeckoId ?? p.base.name}): may restrict transfers`);
    if (!QUOTES.has(p.quote.address)) fail("quote_token", `quote ${p.quote.symbol ?? p.quote.address}`);
    if (QUOTES.has(t)) fail("token_is_usdc_or_weth", `token ${p.base.symbol ?? t}`);
    if (!(p.reserveUsd !== null && p.reserveUsd >= f.minReserveUsd)) fail("liquidity", `liquidity $${Math.round(p.reserveUsd ?? 0)} < $${f.minReserveUsd}`);
    if (!(p.volume24hUsd !== null && p.volume24hUsd >= f.minVolume24hUsd)) fail("volume_24h", `24h volume $${Math.round(p.volume24hUsd ?? 0)} < $${f.minVolume24hUsd}`);
    if (!(p.ageH !== null && p.ageH >= f.minPoolAgeH)) fail("pool_age", `pool age ${p.ageH === null ? "?" : p.ageH.toFixed(1)}h < ${f.minPoolAgeH}h`);
    // No community data is not "no reports": it fails.
    if (p.susReports === null) fail("suspicious_reports", "community data missing");
    else if (p.susReports > f.maxSusReports) fail("suspicious_reports", `${p.susReports} suspicious report(s)`);
    else if (reported.has(t)) fail("suspicious_reports", "suspicious report(s) on another pool of this token");
    if (passedTokens.has(t)) fail("duplicate_token", "token already passed in a higher-ranked pool");
    if (o.held?.has(t)) fail("already_held", "already held");
    if (o.blocked?.has(t)) fail("blocked", "blocked after a failed check");
    if (!why.length) passedTokens.add(t);
    if (why.length) res.dropped.push({ rank: p.rank, pool: p.address, token: t, symbol: p.base.symbol, reasons: why, detail });
    else res.passed.push(p);
  }
  return res;
}

export interface Sellability {
  token: string;
  symbol: string | null;
  ok: boolean;
  testUsd: number;
  /** Raw token amount the $testUsd buy quote gives, and the USDC the sell quote gives back. */
  tokenOut: string | null;
  usdcBack: number | null;
  lossPct: number | null;
  routing: { buy: string | null; sell: string | null };
  route: { buy: string | null; sell: string | null };
  transferFeeBps: { buy: number; sell: number } | null;
  reason: string;
}

/**
 * A round trip in quotes: buy `testUsd` of the token with USDC, sell what that
 * buys back. Nothing is signed or sent. Fails on: no route, non-CLASSIC
 * routing, a transfer fee reported on the route, a loss above the limit.
 */
export async function sellability(
  token: TokenRef,
  o: { testUsd: number; maxLossPct: number; slippagePct: number; wallet: string; uniswapKey: string; fetchImpl?: typeof fetch }
): Promise<Sellability> {
  const r: Sellability = {
    token: token.address,
    symbol: token.symbol,
    ok: false,
    testUsd: o.testUsd,
    tokenOut: null,
    usdcBack: null,
    lossPct: null,
    routing: { buy: null, sell: null },
    route: { buy: null, sell: null },
    transferFeeBps: null,
    reason: "",
  };
  const f = o.fetchImpl ?? fetch;
  let buy: uni.QuoteResponse;
  try {
    buy = await uni.quote({ wallet: o.wallet, tokenIn: USDC, tokenOut: token.address, amount: toUnits(o.testUsd, 6).toString(), slippagePct: o.slippagePct }, o.uniswapKey, f);
  } catch (err) {
    r.reason = `no buy quote: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
    return r;
  }
  r.routing.buy = buy.routing;
  r.route.buy = buy.quote?.routeString ?? null;
  r.tokenOut = buy.quote?.output?.amount ?? null;
  if (buy.routing !== "CLASSIC") {
    r.reason = `buy routing ${buy.routing}, not CLASSIC`;
    return r;
  }
  if (!r.tokenOut || BigInt(r.tokenOut) <= 0n) {
    r.reason = "buy quote gives no tokens";
    return r;
  }
  let sell: uni.QuoteResponse;
  try {
    sell = await uni.quote({ wallet: o.wallet, tokenIn: token.address, tokenOut: USDC, amount: r.tokenOut, slippagePct: o.slippagePct }, o.uniswapKey, f);
  } catch (err) {
    r.reason = `no sell quote: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
    return r;
  }
  r.routing.sell = sell.routing;
  r.route.sell = sell.quote?.routeString ?? null;
  const fb = uni.transferFeeBps(buy.quote, token.address);
  const fs = uni.transferFeeBps(sell.quote, token.address);
  r.transferFeeBps = fb || fs ? { buy: Math.max(fb?.buy ?? 0, fs?.buy ?? 0), sell: Math.max(fb?.sell ?? 0, fs?.sell ?? 0) } : null;
  if (sell.routing !== "CLASSIC") {
    r.reason = `sell routing ${sell.routing}, not CLASSIC`;
    return r;
  }
  const back = sell.quote?.output?.amount;
  r.usdcBack = back ? Number(BigInt(back)) / 1e6 : null;
  if (r.usdcBack === null) {
    r.reason = "sell quote gives no USDC";
    return r;
  }
  r.lossPct = Math.round((1 - r.usdcBack / o.testUsd) * 10_000) / 100;
  if (r.transferFeeBps && (r.transferFeeBps.buy > 0 || r.transferFeeBps.sell > 0)) {
    r.reason = `transfer fee on the route (buy ${r.transferFeeBps.buy} bps, sell ${r.transferFeeBps.sell} bps)`;
    return r;
  }
  if (r.lossPct > o.maxLossPct) {
    r.reason = `round trip loses ${r.lossPct}% (limit ${o.maxLossPct}%)`;
    return r;
  }
  r.ok = true;
  r.reason = `round trip loses ${r.lossPct}%`;
  return r;
}
