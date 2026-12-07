/**
 * Settings of Autonomous Trading (the event-driven part of AA, on Railway).
 * All from the environment; secrets (Circle, Upstash, Uniswap, Anthropic) are
 * Railway variables and never in the repository.
 *
 *   TRADING_DRY_RUN            "false" sends swaps; anything else stops after the
 *                              quote, the Permit2 signature and /swap (default)
 *   TRADING_WATCH_POOLS        watched Uniswap v3 USDC/WETH pools on Base, comma separated
 *   TRADING_MIN_EVENT_USD      50000      TRADING_COOLDOWN_MIN        30
 *   TRADING_DATA_PER_TRIGGER_USD 0.05     TRADING_DATA_DAILY_USD      0.5
 *   TRADING_SWAP_MAX_USD       5          TRADING_SWAP_DAILY_MAX_USD  20
 *   TRADING_SLIPPAGE_PCT       0.5        TRADING_QUOTE_MAX_AGE_SEC   30
 *   TRADING_REVIEW_AFTER_SEC   3600
 *   TRADING_RESERVE_USDC       10   USDC kept in the wallet for the 06:00 purchases:
 *                                   no data purchase or buy swap may take it below this
 *   TRADING_LLM_MODEL          claude-opus-5-5   TRADING_LLM_EFFORT  medium
 *   TRADING_WATCH              "true" turns on the minute watch of the WETH pool's Swap
 *                              logs (V1 trigger; off by default since 2026-12-06)
 *
 * Trending selection (V2, 2026-12-06): every TRADING_SELECT_EVERY_MIN the agent
 * buys CoinGecko's Base trending pools, filters them in code, checks each can
 * be sold back, buys token info for the top few, and Claude picks 0 or 1 to
 * buy. Positions are reviewed every TRADING_EXIT_EVERY_MIN and sold in code.
 *   TRADING_SELECT             "false" stops the select cycle
 *   TRADING_SELECT_EVERY_MIN   180     TRADING_EXIT_EVERY_MIN      5
 *   TRADING_DEXES              uniswap-v2-base,uniswap-v3-base,uniswap-v4-base
 *                              pools the swap can route through (Uniswap only)
 *   TRADING_EXCLUDE_TOKENS     tokenized-stock|tokenized stock|xstock (regex on the
 *                              token's CoinGecko id and name: transfer-restricted tokens)
 *   TRADING_MIN_RESERVE_USD    100000  pool liquidity (reserve_in_usd)
 *   TRADING_MIN_VOLUME_24H_USD 50000   TRADING_MIN_POOL_AGE_H      24
 *   TRADING_MAX_SUS_REPORTS    0       CoinGecko community "suspicious" reports
 *   TRADING_SELL_TEST_USD      5       TRADING_MAX_ROUND_TRIP_LOSS_PCT 3
 *   TRADING_TOKEN_INFO_TOP     3       candidates whose token info is bought
 *   TRADING_DATA_PER_SELECT_USD 0.05
 *   TRADING_BUY_MAX_USD        5       per buy
 *   TRADING_HELD_MAX_USD       20      cost of all open positions together
 *   TRADING_MAX_TOKENS         3       open positions at once
 *   TRADING_TOKEN_SLIPPAGE_PCT 1
 *   TRADING_TAKE_PROFIT_PCT    20      TRADING_STOP_LOSS_PCT       10
 *   TRADING_MAX_HOLD_H         48
 *   TRADING_TRIGGER_TOKEN      Bearer token of POST /api/trading/trigger
 *   UNISWAP_API_KEY, ANTHROPIC_API_KEY
 *   CIRCLE_EVM_WALLET_ID / CIRCLE_EVM_WALLET_ADDRESS   the one wallet (x402 and swaps)
 */

export type Env = Record<string, string | undefined>;

export const CHAIN_ID = 8453;
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const WETH = "0x4200000000000000000000000000000000000006";
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
/** Uniswap v3 USDC/WETH 0.3% on Base — the largest USDC/WETH pool by TVL and volume (GeckoTerminal, 2026-12-02). */
export const DEFAULT_POOL = "0x6c561b446416e1a00e8e93e221854d6ea4171372";
/** Uniswap v3 Swap(address,address,int256,int256,uint160,uint128,int24). */
export const V3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

export interface Settings {
  dryRun: boolean;
  pools: string[];
  minEventUsd: number;
  cooldownMs: number;
  dataPerTriggerUsd: number;
  dataDailyUsd: number;
  swapMaxUsd: number;
  swapDailyMaxUsd: number;
  slippagePct: number;
  quoteMaxAgeMs: number;
  reviewAfterSec: number;
  llmModel: string;
  llmEffort: "low" | "medium" | "high" | "xhigh" | "max";
  /** USDC kept in the wallet for the 06:00 purchases. */
  reserveUsdc: number;
  baseRpc: string;
  /** V1: the WETH pool's Swap-log watcher. Off unless TRADING_WATCH=true. */
  watch: boolean;
  /** V2: trending selection. */
  select: boolean;
  selectEveryMs: number;
  exitEveryMs: number;
  filters: {
    /** GeckoTerminal dex ids the swap can route through. */
    dexes: string[];
    /** Tokens to leave out (CoinGecko id or name), e.g. tokenized stocks. */
    excludeTokens: RegExp | null;
    minReserveUsd: number;
    minVolume24hUsd: number;
    minPoolAgeH: number;
    maxSusReports: number;
    sellTestUsd: number;
    maxRoundTripLossPct: number;
  };
  tokenInfoTop: number;
  dataPerSelectUsd: number;
  buyMaxUsd: number;
  heldMaxUsd: number;
  maxTokens: number;
  tokenSlippagePct: number;
  takeProfitPct: number;
  stopLossPct: number;
  maxHoldMs: number;
}

const num = (v: string | undefined, fallback: number, min = 0) => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= min ? n : fallback;
};

const regex = (s: string): RegExp | null => {
  if (!s.trim()) return null;
  try {
    return new RegExp(s, "i");
  } catch {
    return /tokenized-stock|tokenized stock|xstock/i;
  }
};

export function settings(env: Env = process.env): Settings {
  return {
    dryRun: env.TRADING_DRY_RUN !== "false",
    pools: (env.TRADING_WATCH_POOLS ?? DEFAULT_POOL)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^0x[0-9a-f]{40}$/.test(s)),
    minEventUsd: num(env.TRADING_MIN_EVENT_USD, 50_000),
    cooldownMs: num(env.TRADING_COOLDOWN_MIN, 30) * 60_000,
    dataPerTriggerUsd: num(env.TRADING_DATA_PER_TRIGGER_USD, 0.05),
    dataDailyUsd: num(env.TRADING_DATA_DAILY_USD, 0.5),
    swapMaxUsd: num(env.TRADING_SWAP_MAX_USD, 5),
    swapDailyMaxUsd: num(env.TRADING_SWAP_DAILY_MAX_USD, 20),
    // Uniswap takes up to two decimals; never above 5% whatever the setting says.
    slippagePct: Math.min(5, Math.round(num(env.TRADING_SLIPPAGE_PCT, 0.5) * 100) / 100),
    quoteMaxAgeMs: num(env.TRADING_QUOTE_MAX_AGE_SEC, 30, 1) * 1000,
    reviewAfterSec: num(env.TRADING_REVIEW_AFTER_SEC, 3600, 60),
    llmModel: env.TRADING_LLM_MODEL || "claude-opus-5-5",
    llmEffort: (["low", "medium", "high", "xhigh", "max"] as const).find((e) => e === env.TRADING_LLM_EFFORT) ?? "medium",
    reserveUsdc: num(env.TRADING_RESERVE_USDC, 10),
    baseRpc: env.BASE_RPC_URL || "https://base-rpc.publicnode.com",
    watch: env.TRADING_WATCH === "true",
    select: env.TRADING_SELECT !== "false",
    selectEveryMs: num(env.TRADING_SELECT_EVERY_MIN, 180, 5) * 60_000,
    exitEveryMs: num(env.TRADING_EXIT_EVERY_MIN, 5, 1) * 60_000,
    filters: {
      dexes: (env.TRADING_DEXES ?? "uniswap-v2-base,uniswap-v3-base,uniswap-v4-base")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
      excludeTokens: regex(env.TRADING_EXCLUDE_TOKENS ?? "tokenized-stock|tokenized stock|xstock"),
      minReserveUsd: num(env.TRADING_MIN_RESERVE_USD, 100_000),
      minVolume24hUsd: num(env.TRADING_MIN_VOLUME_24H_USD, 50_000),
      minPoolAgeH: num(env.TRADING_MIN_POOL_AGE_H, 24),
      maxSusReports: num(env.TRADING_MAX_SUS_REPORTS, 0),
      sellTestUsd: num(env.TRADING_SELL_TEST_USD, 5, 0.5),
      maxRoundTripLossPct: num(env.TRADING_MAX_ROUND_TRIP_LOSS_PCT, 3),
    },
    tokenInfoTop: Math.floor(num(env.TRADING_TOKEN_INFO_TOP, 3, 0)),
    dataPerSelectUsd: num(env.TRADING_DATA_PER_SELECT_USD, 0.05),
    buyMaxUsd: num(env.TRADING_BUY_MAX_USD, 5),
    heldMaxUsd: num(env.TRADING_HELD_MAX_USD, 20),
    maxTokens: Math.floor(num(env.TRADING_MAX_TOKENS, 3)),
    tokenSlippagePct: Math.min(5, Math.round(num(env.TRADING_TOKEN_SLIPPAGE_PCT, 1) * 100) / 100),
    takeProfitPct: num(env.TRADING_TAKE_PROFIT_PCT, 20),
    stopLossPct: num(env.TRADING_STOP_LOSS_PCT, 10),
    maxHoldMs: num(env.TRADING_MAX_HOLD_H, 48, 0.1) * 3_600_000,
  };
}

/** JST calendar day, the unit of every daily cap (as the 06:00 purchase counts). */
export const jstDay = (d = new Date()) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
