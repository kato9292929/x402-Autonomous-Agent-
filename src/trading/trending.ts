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
 *      (sellability): a quote buying it for $5, then a quote selling what that
 *      buys back to USDC, on Uniswap first and on KyberSwap when Uniswap has no
 *      route; the round trip may lose at most 3% and the route may report no
 *      transfer fee.
 */
import { trustedSeller, trustedTarget } from "./trusted";
import type { CatalogEntry, CuratedItem, Target } from "../spbuy/select";
import { selectTargets } from "../spbuy/select";
import { USDC, WETH, type Settings } from "./config";
import { toUnits } from "./swap";
import { quoteOut, VENUES, type QuoteOut, type Venue } from "./venue";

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
 * The Seller Probe verdict the CoinGecko purchases rest on: a CoinGecko
 * onchain x402 endpoint in today's selection (as described, fresh, payable,
 * listed). The onchain token endpoint first; otherwise any other CoinGecko
 * onchain endpoint (search/pools …) — the same seller, API and payment. On
 * 2026-12-07 Seller Probe moved the token endpoint to A1 ("usage not
 * published") while search/pools stayed as described; resting on the token
 * endpoint alone stopped every purchase. The trending, token-info and
 * token-price requests are built from the one returned (`Target.id` records
 * which).
 */
export function coingeckoBase(items: CuratedItem[], catalog: Map<string, CatalogEntry | null>, now: Date): Target | null {
  const { targets, refused } = selectTargets(items, catalog, { today: now });
  const isToken = (host: string, url: string) => host === COINGECKO && ONCHAIN_TOKEN.test(pathOf(url));
  const isOnchain = (host: string, url: string) => host === COINGECKO && /\/api\/v3\/x402\/onchain\/./.test(pathOf(url));
  // The per-operator limit of the 06:00 selection does not apply here: an
  // endpoint refused only for that passed every other condition.
  const capped = (match: (h: string, u: string) => boolean): Target | null => {
    const r = refused.find((x) => match(x.host, x.url) && /同じ事業者の上限/.test(x.reason));
    return r ? selectTargets(items.filter((i) => i.id === r.id), catalog, { today: now }).targets[0] ?? null : null;
  };
  return (
    targets.find((x) => isToken(x.host, x.url)) ??
    capped(isToken) ??
    targets.find((x) => isOnchain(x.host, x.url)) ??
    capped(isOnchain) ??
    null
  );
}

/**
 * CoinGecko as a trusted seller (config/trusted-sellers.json, 2026-12-16): the
 * request every CoinGecko purchase is built from, without Seller Probe's
 * verdict. Paid on Base unless the chain's dataTarget says otherwise; at most
 * the seller's maxUsdPerCall. Null when CoinGecko is not on the list (then
 * coingeckoBase, Seller Probe's verdict, is used).
 */
export function coingeckoTrusted(): Target | null {
  const s = trustedSeller(COINGECKO);
  if (!s) return null;
  return trustedTarget(s, { key: "coingecko", method: "GET", url: `https://${COINGECKO}${API_ROOT}/search/pools`, network: "eip155:8453", priceUsd: 0.005 });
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

/** EVM addresses are compared lowercase; Solana mints are case-sensitive base58. */
export const normAddr = (network: string) => (network === "solana" ? (s: string) => s : (s: string) => s.toLowerCase());

/** GET …/onchain/networks/{network}/trending_pools?duration=1h&include=…&include_gt_community_data=true */
export function trendingTarget(base: Target, network = "base"): Target {
  return pointAt(base, `${API_ROOT}/networks/${network}/trending_pools`, TRENDING_QUERY, [], "trending pools");
}

/** GET …/onchain/networks/{network}/tokens/{address}?include=top_pools */
export function tokenInfoTarget(base: Target, address: string, network = "base"): Target {
  const a = normAddr(network)(address);
  return pointAt(base, `${API_ROOT}/networks/${network}/tokens/${a}`, { include: "top_pools" }, [{ in: "path", name: "address", value: a }], "token info");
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
  const s = String(id ?? "");
  const i = s.lastIndexOf("_");
  return { network: i > 0 ? s.slice(0, i).toLowerCase() : null, address: i >= 0 ? s.slice(i + 1) : s };
};

/** The trending_pools JSON:API body → pools in CoinGecko's order. `network` decides address case (Solana keeps it). */
export function parseTrending(json: unknown, now: Date = new Date(), network = "base"): TrendingPool[] {
  const j = json as { data?: any[]; included?: any[] } | null;
  if (!j || !Array.isArray(j.data)) return [];
  const norm = normAddr(network);
  const inc = new Map((j.included ?? []).map((x: any) => [String(x?.id ?? ""), x]));
  const token = (rel: any): TokenRef => {
    const id = String(rel?.data?.id ?? "");
    const a = inc.get(id)?.attributes ?? {};
    return { address: norm(String(a.address ?? idAddr(id).address)), symbol: a.symbol ?? null, name: a.name ?? null, decimals: num(a.decimals), coingeckoId: a.coingecko_coin_id ?? null };
  };
  return j.data.map((p: any, i: number) => {
    const a = p?.attributes ?? {};
    const r = p?.relationships ?? {};
    const created = typeof a.pool_created_at === "string" ? a.pool_created_at : null;
    const ageMs = created ? now.getTime() - Date.parse(created) : NaN;
    const pc = a.price_change_percentage ?? {};
    return {
      rank: i + 1,
      address: norm(String(a.address ?? idAddr(p?.id).address)),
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

/**
 * A token-info answer (tokens/{address}?include=top_pools) read as a pool, so a
 * token found by Nansen goes through the same filters as a trending one: the
 * most liquid top pool where the token is the base token. CoinGecko's token
 * info carries no community data, so its suspicious-report count is unknown.
 */
export function poolFromTokenInfo(json: unknown, token: string, network: string, now: Date = new Date()): TrendingPool | null {
  const j = json as { data?: any; included?: any[] } | null;
  const t = j?.data;
  if (!t) return null;
  const norm = normAddr(network);
  const pools = (j?.included ?? []).filter((x: any) => x?.type === "pool" && norm(idAddr(x?.relationships?.base_token?.data?.id).address) === norm(token));
  if (!pools.length) return null;
  pools.sort((a: any, b: any) => (num(b?.attributes?.reserve_in_usd) ?? 0) - (num(a?.attributes?.reserve_in_usd) ?? 0));
  const tokenId = String(t.id ?? `${network}_${token}`);
  const parsed = parseTrending({ data: [pools[0]], included: [{ id: tokenId, type: "token", attributes: t.attributes ?? {} }] }, now, network)[0];
  return parsed ? { ...parsed, rank: 0, susReports: null } : null;
}

/** The conditions, in the order they are reported. */
export const FILTERS = [
  "network",
  "quote_token",
  "token_is_usdc_or_weth",
  "liquidity",
  "volume_24h",
  "pool_age",
  "suspicious_reports",
  "duplicate_token",
  "already_held",
  "blocked",
  "market_closed",
  "stocks_off",
  "stablecoin",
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
  o: {
    held?: Set<string>;
    blocked?: Set<string>;
    marketOpen?: boolean;
    isStock?: (t: TokenRef) => boolean;
    /** false: tokenized stocks may not be bought on this chain (Solana's xStocks while their eligibility is unconfirmed). */
    stocksAllowed?: boolean;
    /** The chain's network id and its quote tokens (default Base: USDC, WETH). */
    network?: string;
    quotes?: Set<string>;
    /** Pools read from token info (Nansen's tokens): no community data is offered there, so none is not a failure. */
    communityOptional?: boolean;
    /** A major token may itself be a quote token other than USDC (WETH on Base): its pool still needs an accepted quote. */
    allowQuoteAsToken?: boolean;
  } = {}
): FilterResult {
  const network = o.network ?? "base";
  const quotes = o.quotes ?? QUOTES;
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
    if (p.network !== network) fail("network", `network ${p.network ?? "?"}`);
    if (!quotes.has(p.quote.address)) fail("quote_token", `quote ${p.quote.symbol ?? p.quote.address}`);
    if (quotes.has(t) && !(o.allowQuoteAsToken && t === WETH.toLowerCase() && p.quote.address !== t)) fail("token_is_usdc_or_weth", `token ${p.base.symbol ?? t}`);
    if (!(p.reserveUsd !== null && p.reserveUsd >= f.minReserveUsd)) fail("liquidity", `liquidity $${Math.round(p.reserveUsd ?? 0)} < $${f.minReserveUsd}`);
    if (!(p.volume24hUsd !== null && p.volume24hUsd >= f.minVolume24hUsd)) fail("volume_24h", `24h volume $${Math.round(p.volume24hUsd ?? 0)} < $${f.minVolume24hUsd}`);
    // A USD stablecoin cannot meet the exit rules; Claude would only be paid to say so.
    const h24 = p.priceChangePct.h24;
    if (f.dropStablecoins !== false && p.priceUsd !== null && Math.abs(p.priceUsd - 1) <= 0.03 && h24 !== null && h24 !== undefined && Math.abs(h24) < 1)
      fail("stablecoin", `USD stablecoin (price $${p.priceUsd.toFixed(4)}, 24h ${h24}%)`);
    if (!(p.ageH !== null && p.ageH >= f.minPoolAgeH)) fail("pool_age", `pool age ${p.ageH === null ? "?" : p.ageH.toFixed(1)}h < ${f.minPoolAgeH}h`);
    // No community data is not "no reports": it fails.
    if (p.susReports === null) {
      if (!o.communityOptional) fail("suspicious_reports", "community data missing");
    }
    else if (p.susReports > f.maxSusReports) fail("suspicious_reports", `${p.susReports} suspicious report(s)`);
    else if (reported.has(t)) fail("suspicious_reports", "suspicious report(s) on another pool of this token");
    if (passedTokens.has(t)) fail("duplicate_token", "token already passed in a higher-ranked pool");
    if (o.held?.has(t)) fail("already_held", "already held");
    if (o.blocked?.has(t)) fail("blocked", "blocked after a failed check");
    // A tokenized stock is bought only while the US market is open.
    const stock = o.isStock?.(p.base) ?? false;
    if (stock && o.stocksAllowed === false) fail("stocks_off", "tokenized stock: not bought on this chain (TRADING_SOL_STOCKS)");
    else if (o.marketOpen === false && stock) fail("market_closed", "tokenized stock: the US market is closed");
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
  /** The venue whose round trip passed (or the last one tried). */
  venue: Venue | null;
  testUsd: number;
  /** Raw token amount the $testUsd buy quote gives, and the USDC the sell quote gives back. */
  tokenOut: string | null;
  usdcBack: number | null;
  lossPct: number | null;
  routing: { buy: string | null; sell: string | null };
  route: { buy: string | null; sell: string | null };
  transferFeeBps: { buy: number; sell: number } | null;
  reason: string;
  /** Venues tried before the one recorded, and why they did not pass. */
  tried: Array<{ venue: Venue; reason: string }>;
}

/**
 * A round trip in quotes: buy `testUsd` of the token with USDC, sell what that
 * buys back. Nothing is signed or sent. Tried on Uniswap first, then KyberSwap
 * (both legs on the same venue). A venue fails on: no route, non-CLASSIC
 * routing (Uniswap), a transfer fee reported on the route, a loss above the limit.
 */
export async function sellability(
  token: TokenRef,
  o: { testUsd: number; maxLossPct: number; slippagePct: number; wallet: string; uniswapKey: string | null; venues?: Venue[]; fetchImpl?: typeof fetch }
): Promise<Sellability> {
  const tried: Array<{ venue: Venue; reason: string }> = [];
  let last: Sellability | null = null;
  for (const venue of o.venues ?? VENUES) {
    const r = await roundTrip(venue, token, o);
    if (r.ok) return { ...r, tried };
    tried.push({ venue, reason: r.reason });
    last = r;
  }
  return { ...(last as Sellability), tried: tried.slice(0, -1), reason: tried.map((t) => `${t.venue}: ${t.reason}`).join("; ") };
}

async function roundTrip(
  venue: Venue,
  token: TokenRef,
  o: { testUsd: number; maxLossPct: number; slippagePct: number; wallet: string; uniswapKey: string | null; fetchImpl?: typeof fetch }
): Promise<Sellability> {
  const r: Sellability = {
    token: token.address,
    symbol: token.symbol,
    ok: false,
    venue,
    testUsd: o.testUsd,
    tokenOut: null,
    usdcBack: null,
    lossPct: null,
    routing: { buy: null, sell: null },
    route: { buy: null, sell: null },
    transferFeeBps: null,
    reason: "",
    tried: [],
  };
  const base = { wallet: o.wallet, slippagePct: o.slippagePct, uniswapKey: o.uniswapKey, fetchImpl: o.fetchImpl };
  let buy: QuoteOut;
  try {
    buy = await quoteOut(venue, { ...base, tokenIn: USDC, tokenOut: token.address, amount: toUnits(o.testUsd, 6).toString() });
  } catch (err) {
    r.reason = `no buy quote: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
    return r;
  }
  r.routing.buy = buy.routing;
  r.route.buy = buy.route;
  r.tokenOut = buy.amountOut.toString();
  let sell: QuoteOut;
  try {
    sell = await quoteOut(venue, { ...base, tokenIn: token.address, tokenOut: USDC, amount: r.tokenOut });
  } catch (err) {
    r.reason = `no sell quote: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`;
    return r;
  }
  r.routing.sell = sell.routing;
  r.route.sell = sell.route;
  const fb = buy.transferFeeBps;
  const fs = sell.transferFeeBps;
  r.transferFeeBps = fb || fs ? { buy: Math.max(fb?.buy ?? 0, fs?.buy ?? 0), sell: Math.max(fb?.sell ?? 0, fs?.sell ?? 0) } : null;
  r.usdcBack = Number(sell.amountOut) / 1e6;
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
  r.reason = `round trip loses ${r.lossPct}% on ${venue}`;
  return r;
}
