/**
 * Nansen over x402 (api.nansen.ai, a trusted seller: config/trusted-sellers.json).
 *
 * x402 v2 only: the payment goes in PAYMENT-SIGNATURE (never X-PAYMENT), every
 * call is a POST with a JSON body. No API key is ever sent: with a key Nansen
 * skips the payment, so it would not be an x402 purchase. The unpaid request
 * carries X-Payer-Address (the wallet that will sign), which gives the
 * campaign's half price on a wallet's first 100 calls. Paid on the chain of
 * the token (Base USDC from the Base wallet, Solana USDC from 7PVT…).
 *
 * What AA buys (prices from the 402s, 2026-12-16):
 *   per candidate   /api/v1/tgm/who-bought-sold       $0.01
 *                   /api/v1/tgm/flow-intelligence     $0.01
 *   per cycle       /api/v1/smart-money/netflow       $0.05  inflows outside the trending list → candidates
 *                   /api/v1/smart-money/dex-trades    $0.05  the tracked wallets' buys → candidates
 *                   /api/v1/profiler/dex-trades       $0.01 a wallet, when the tracked wallets are not in dex-trades
 *   per day         /api/v1/smart-money/pnl-leaderboard ×2 (30d, 90d)  $0.05 each → the tracking list
 *
 * The tracking list: wallets in the top N of the spot Smart Money PnL
 * leaderboard for both 30 and 90 days (not the 7-day board, not the
 * Hyperliquid perp board: AA trades spot, and perp ROI is not a return on
 * capital), sorted and filtered by realized spot PnL, win rate and trade
 * count (config/smart-money.json). Their buys are candidates; AA never copies
 * a trade (the delay from detection to fill would work against it): Claude
 * and the code's conditions still decide.
 */
import * as fs from "fs";
import * as path from "path";
import { trustedSeller, trustedTarget } from "./trusted";
import type { Target } from "../spbuy/select";

export const NANSEN_HOST = "api.nansen.ai";
const BASE_URL = `https://${NANSEN_HOST}`;

export type NansenKind = "who_bought_sold" | "flow_intelligence" | "netflow" | "dex_trades" | "profiler_dex_trades" | "pnl_leaderboard";

export const NANSEN_PATH: Record<NansenKind, string> = {
  who_bought_sold: "/api/v1/tgm/who-bought-sold",
  flow_intelligence: "/api/v1/tgm/flow-intelligence",
  netflow: "/api/v1/smart-money/netflow",
  dex_trades: "/api/v1/smart-money/dex-trades",
  profiler_dex_trades: "/api/v1/profiler/dex-trades",
  pnl_leaderboard: "/api/v1/smart-money/pnl-leaderboard",
};
/** List prices (the 402 states the price paid; these only budget the cycle). */
export const NANSEN_PRICE: Record<NansenKind, number> = {
  who_bought_sold: 0.01,
  flow_intelligence: 0.01,
  netflow: 0.05,
  dex_trades: 0.05,
  profiler_dex_trades: 0.01,
  pnl_leaderboard: 0.05,
};

export interface SmartMoneyConfig {
  enabled: boolean;
  /** enabled false: the leaderboards and the tracked wallets' trades are not bought. */
  trackedTraders: { enabled?: boolean; timeframes: number[]; top: number; minTrades: number; minWinRate: number | null; orderBy: string };
  trackedBuys: { perPage: number; minTradeUsd: number; profilerFallbackMax: number };
  /** enabled false: netflow is not bought. */
  netflow: { enabled?: boolean; perPage: number; minNetflow24hUsd: number; maxAdded: number };
  perCandidate: { max: number; flowTimeframe: string; whoBoughtSoldPerPage: number };
  maxAddedCandidates: number;
  budget: { keepForCoinGeckoUsd: number; floorUsd: Record<NansenKind, number> };
}

export const DEFAULT_SMART_MONEY: SmartMoneyConfig = {
  enabled: true,
  trackedTraders: { timeframes: [30, 90], top: 20, minTrades: 10, minWinRate: null, orderBy: "realized_pnl_usd" },
  trackedBuys: { perPage: 100, minTradeUsd: 1000, profilerFallbackMax: 3 },
  netflow: { perPage: 10, minNetflow24hUsd: 25000, maxAdded: 3 },
  perCandidate: { max: 4, flowTimeframe: "1d", whoBoughtSoldPerPage: 10 },
  maxAddedCandidates: 4,
  budget: { keepForCoinGeckoUsd: 0.1, floorUsd: { profiler_dex_trades: 0.25, flow_intelligence: 0.2, netflow: 0.15, who_bought_sold: 0.1, dex_trades: 0.05, pnl_leaderboard: 0 } },
};

let cfgOverride: SmartMoneyConfig | null = null;
export function setSmartMoneyForTest(c: SmartMoneyConfig | null): void {
  cfgOverride = c;
}

/** config/smart-money.json over the defaults; TRADING_NANSEN=false turns Nansen off. */
export function smartMoneyConfig(): SmartMoneyConfig {
  if (cfgOverride) return cfgOverride;
  let j: any = {};
  try {
    j = JSON.parse(fs.readFileSync(path.join(process.cwd(), "config", "smart-money.json"), "utf8"));
  } catch {
    j = {};
  }
  const d = DEFAULT_SMART_MONEY;
  const merge = <T extends object>(a: T, b: any): T => ({ ...a, ...Object.fromEntries(Object.entries(b ?? {}).filter(([k]) => !k.startsWith("_"))) }) as T;
  return {
    enabled: (j.enabled ?? d.enabled) !== false && process.env.TRADING_NANSEN !== "false",
    trackedTraders: merge(d.trackedTraders, j.trackedTraders),
    trackedBuys: merge(d.trackedBuys, j.trackedBuys),
    netflow: merge(d.netflow, j.netflow),
    perCandidate: merge(d.perCandidate, j.perCandidate),
    maxAddedCandidates: Number(j.maxAddedCandidates ?? d.maxAddedCandidates),
    budget: { keepForCoinGeckoUsd: Number(j.budget?.keepForCoinGeckoUsd ?? d.budget.keepForCoinGeckoUsd), floorUsd: merge(d.budget.floorUsd, j.budget?.floorUsd) },
  };
}

/** Nansen's chain name for AA's chain. */
export const nansenChain = (chain: "base" | "solana") => chain;

/** A Nansen purchase: POST, the JSON body, X-Payer-Address, paid on the chain's network. No key header, ever. */
export function nansenTarget(kind: NansenKind, body: Record<string, unknown>, o: { network: string; payer: string | null; label?: string }): Target | null {
  const seller = trustedSeller(NANSEN_HOST);
  if (!seller) return null;
  return trustedTarget(seller, {
    key: kind,
    method: "POST",
    url: BASE_URL + NANSEN_PATH[kind],
    body,
    headers: o.payer ? { "X-Payer-Address": o.payer } : undefined,
    network: o.network,
    priceUsd: NANSEN_PRICE[kind],
    description: o.label ?? null,
  });
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const nansenBodies = {
  whoBoughtSold: (chain: string, token: string, perPage: number) => ({ chain, token_address: token, pagination: { page: 1, per_page: perPage }, order_by: [{ field: "net_volume_usd", direction: "DESC" }] }),
  flow: (chain: string, token: string, timeframe: string) => ({ chain, token_address: token, timeframe }),
  netflow: (chain: string, perPage: number) => ({ chains: [chain], pagination: { page: 1, per_page: perPage }, order_by: [{ field: "net_flow_24h_usd", direction: "DESC" }] }),
  leaderboard: (chain: string, timeframe: number, c: SmartMoneyConfig["trackedTraders"]) => ({
    chains: [chain],
    timeframe,
    filters: { n_trades: { min: c.minTrades } },
    pagination: { page: 1, per_page: c.top },
    order_by: [{ field: c.orderBy, direction: "DESC" }],
  }),
  dexTrades: (chain: string, traders: string[], perPage: number) => ({
    chains: [chain],
    filters: { trader_address: traders },
    pagination: { page: 1, per_page: perPage },
    order_by: [{ field: "block_timestamp", direction: "DESC" }],
  }),
  profilerTrades: (chain: string, address: string, sinceMs: number, nowMs: number) => ({
    address,
    chain,
    date: { from: isoDay(sinceMs), to: isoDay(nowMs + 86_400_000) },
    pagination: { page: 1, per_page: 50 },
    order_by: [{ field: "block_timestamp", direction: "DESC" }],
  }),
};

const rows = (json: unknown): any[] => {
  const d = (json as { data?: unknown } | null)?.data;
  return Array.isArray(d) ? d : [];
};
const n = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export interface TrackedWallet {
  address: string;
  label: string | null;
  /** Per timeframe (days): spot realized and total PnL, win rate, trades. */
  stats: Record<string, { realized_pnl_usd: number | null; total_pnl_usd: number | null; win_rate: number | null; n_trades: number | null }>;
}

export interface TrackedList {
  date: string;
  chain: string;
  wallets: TrackedWallet[];
  /** Wallets on each board after the filters, and on both. */
  counts: Record<string, number> & { both: number };
  settings: SmartMoneyConfig["trackedTraders"];
}

/** Pure: the wallets in the top N of every timeframe's board, after the trade-count and win-rate floors. */
export function trackedFrom(boards: Record<string, unknown>, c: SmartMoneyConfig["trackedTraders"], chain: string, date: string): TrackedList {
  const keep = (r: any) => (n(r?.n_trades) ?? 0) >= c.minTrades && (c.minWinRate === null || (n(r?.win_rate) ?? -1) >= c.minWinRate);
  const byTf = Object.fromEntries(
    Object.entries(boards).map(([tf, json]) => [
      tf,
      rows(json)
        .filter(keep)
        .sort((a, b) => (n(b?.[c.orderBy]) ?? -Infinity) - (n(a?.[c.orderBy]) ?? -Infinity))
        .slice(0, c.top),
    ])
  );
  const tfs = Object.keys(byTf);
  const key = (a: string) => (chain === "solana" ? a : a.toLowerCase());
  const maps = tfs.map((tf) => new Map(byTf[tf].map((r: any) => [key(String(r.address ?? "")), r])));
  const both = tfs.length ? [...maps[0].keys()].filter((a) => a && maps.every((m) => m.has(a))) : [];
  const wallets: TrackedWallet[] = both.map((a) => ({
    address: a,
    label: maps[0].get(a)?.address_label ?? null,
    stats: Object.fromEntries(
      tfs.map((tf, i) => {
        const r = maps[i].get(a);
        return [`${tf}d`, { realized_pnl_usd: n(r?.realized_pnl_usd), total_pnl_usd: n(r?.total_pnl_usd), win_rate: n(r?.win_rate), n_trades: n(r?.n_trades) }];
      })
    ),
  }));
  return { date, chain, wallets, counts: { ...Object.fromEntries(tfs.map((tf, i) => [`${tf}d`, maps[i].size])), both: wallets.length }, settings: c };
}

export interface TrackedBuy {
  token: string;
  symbol: string | null;
  /** Each tracked wallet's buys of it since the last cycle: when and how much. */
  buys: Array<{ wallet: string; label: string | null; at: string; valueUsd: number | null; tx: string | null }>;
  totalUsd: number;
}

/** Pure: buys of non-quote tokens by tracked wallets since `sinceMs`, grouped by token, largest first. */
export function trackedBuys(json: unknown, tracked: TrackedList, sinceMs: number, o: { quotes: Set<string>; minTradeUsd: number; norm: (a: string) => string }): TrackedBuy[] {
  const who = new Set(tracked.wallets.map((w) => w.address));
  const key = (a: string) => (tracked.chain === "solana" ? a : a.toLowerCase());
  const by = new Map<string, TrackedBuy>();
  for (const t of rows(json)) {
    const wallet = key(String(t?.trader_address ?? ""));
    if (!who.has(wallet)) continue;
    const at = String(t?.block_timestamp ?? "");
    const ms = Date.parse(at.endsWith("Z") || /[+-]\d\d:?\d\d$/.test(at) ? at : `${at}Z`);
    if (!Number.isFinite(ms) || ms <= sinceMs) continue;
    const token = o.norm(String(t?.token_bought_address ?? ""));
    if (!token || o.quotes.has(token)) continue;
    const v = n(t?.trade_value_usd);
    if (v !== null && v < o.minTradeUsd) continue;
    const g: TrackedBuy = by.get(token) ?? { token, symbol: t?.token_bought_symbol ?? null, buys: [], totalUsd: 0 };
    g.buys.push({ wallet, label: t?.trader_address_label ?? null, at, valueUsd: v, tx: t?.transaction_hash ?? null });
    g.totalUsd += v ?? 0;
    by.set(token, g);
  }
  return [...by.values()].sort((a, b) => b.totalUsd - a.totalUsd);
}

/** Pure: whether the tracked wallets appear in a dex-trades answer at all. */
export const trackedSeen = (json: unknown, tracked: TrackedList) => {
  const key = (a: string) => (tracked.chain === "solana" ? a : a.toLowerCase());
  const who = new Set(tracked.wallets.map((w) => w.address));
  return rows(json).some((t) => who.has(key(String(t?.trader_address ?? ""))));
};

export interface NetflowPick {
  token: string;
  symbol: string | null;
  row: unknown;
}

/** Pure: tokens with the largest 24h smart-money inflow at or above the floor, outside `exclude`. */
export function netflowPicks(json: unknown, o: { minUsd: number; max: number; exclude: Set<string>; quotes: Set<string>; norm: (a: string) => string }): NetflowPick[] {
  return rows(json)
    .map((r) => ({ token: o.norm(String(r?.token_address ?? "")), symbol: r?.token_symbol ?? null, flow: n(r?.net_flow_24h_usd), row: r }))
    .filter((r) => r.token && r.flow !== null && r.flow >= o.minUsd && !o.exclude.has(r.token) && !o.quotes.has(r.token))
    .sort((a, b) => (b.flow ?? 0) - (a.flow ?? 0))
    .slice(0, o.max)
    .map(({ token, symbol, row }) => ({ token, symbol, row }));
}

/** Whether an answer carries data (a stock token Nansen does not cover answers empty). */
export const hasRows = (json: unknown) => {
  const d = (json as { data?: unknown } | null)?.data;
  return Array.isArray(d) ? d.length > 0 : d !== null && d !== undefined && typeof d === "object" && Object.keys(d as object).length > 0;
};

/** who-bought-sold's gross volumes: a day's trading added up, which can pass the market cap (a market maker trades the same tokens many times). */
const GROSS = /^(bought|sold|trade)_volume_usd$/;
/** How many times the market cap a gross volume may be before the answer is held back (2026-12-30). */
export const GROSS_TIMES = 10;

/**
 * A Nansen answer with a USD figure that cannot be right next to the token's market cap (FDV
 * when CoinGecko has no market cap): a net figure (net_volume_usd, flow-intelligence) above
 * the cap — nobody gains or loses more than the whole token is worth — or a gross volume
 * above 10 times it. The answer is not given to Claude; it is still paid for, kept and
 * stored. Null: nothing above the limit, or no cap to compare with.
 */
export function implausibleNansen(json: unknown, capUsd: number | null): { field: string; valueUsd: number; capUsd: number; times?: number } | null {
  if (capUsd === null || !(capUsd > 0)) return null;
  const d = (json as { data?: unknown } | null)?.data;
  const rows = Array.isArray(d) ? d : d && typeof d === "object" ? [d] : [];
  for (const [i, row] of rows.entries()) {
    if (!row || typeof row !== "object") continue;
    for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
      if (!/_usd$/.test(k)) continue;
      const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      const times = GROSS.test(k) ? GROSS_TIMES : 1;
      if (Number.isFinite(x) && Math.abs(x) > capUsd * times) return { field: `data.${Array.isArray(d) ? `${i}.` : ""}${k}`, valueUsd: x, capUsd, ...(times > 1 ? { times } : {}) };
    }
  }
  return null;
}
