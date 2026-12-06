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
 *   TRADING_LLM_MODEL          claude-opus-5-5   TRADING_LLM_EFFORT  high
 *   TRADING_WATCH              "false" stops the minute watch of the pools' Swap logs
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
}

const num = (v: string | undefined, fallback: number, min = 0) => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= min ? n : fallback;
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
    llmEffort: (["low", "medium", "high", "xhigh", "max"] as const).find((e) => e === env.TRADING_LLM_EFFORT) ?? "high",
    reserveUsdc: num(env.TRADING_RESERVE_USDC, 10),
    baseRpc: env.BASE_RPC_URL || "https://base-rpc.publicnode.com",
  };
}

/** JST calendar day, the unit of every daily cap (as the 06:00 purchase counts). */
export const jstDay = (d = new Date()) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
