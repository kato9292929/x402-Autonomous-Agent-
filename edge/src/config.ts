/**
 * Settings of the event-driven agent. Everything the owner may want to change
 * is a `vars` entry in wrangler.jsonc; secrets come from `wrangler secret put`
 * and never from the repository.
 */

export interface Env {
  SwapAgent: DurableObjectNamespace;

  // ── secrets (wrangler secret put) ──
  CIRCLE_API_KEY?: string;
  CIRCLE_ENTITY_SECRET?: string;
  UNISWAP_API_KEY?: string;
  ALCHEMY_SIGNING_KEY?: string;
  /** Bearer token for POST /trigger and /admin/*. */
  TRIGGER_TOKEN?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  /** Claude API key: the decision. */
  ANTHROPIC_API_KEY?: string;

  // ── vars ──
  /** "false" sends swaps; anything else stops after the quote, the Permit2 signature and /swap. */
  DRY_RUN?: string;
  /** Watched Uniswap pools on Base, comma separated (token0 WETH / token1 USDC). */
  WATCH_POOLS?: string;
  MIN_EVENT_USD?: string;
  COOLDOWN_MIN?: string;
  DATA_BUDGET_PER_TRIGGER_USD?: string;
  DATA_BUDGET_DAILY_USD?: string;
  SWAP_MAX_USD?: string;
  SWAP_DAILY_MAX_USD?: string;
  SLIPPAGE_PCT?: string;
  QUOTE_MAX_AGE_SEC?: string;
  REVIEW_AFTER_SEC?: string;
  /** Claude model and effort for the decision. */
  LLM_MODEL?: string;
  LLM_EFFORT?: string;
  BASE_RPC_URL?: string;
  /** AA's existing Base wallet: pays x402 only. */
  X402_WALLET_ID?: string;
  X402_WALLET_ADDRESS?: string;
  /** The swap wallet (same wallet set, created by POST /admin/create-swap-wallet). */
  SWAP_WALLET_ID?: string;
  SWAP_WALLET_ADDRESS?: string;
  CIRCLE_WALLET_SET_ID?: string;
  /** Seller Probe's curated.json (same source as the 06:00 purchase). */
  SP_BUY_CURATED_URL?: string;
}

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
  baseRpc: string;
}

const num = (v: string | undefined, fallback: number, min = 0) => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= min ? n : fallback;
};

export function settings(env: Partial<Env>): Settings {
  return {
    dryRun: env.DRY_RUN !== "false",
    pools: (env.WATCH_POOLS ?? DEFAULT_POOL)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^0x[0-9a-f]{40}$/.test(s)),
    minEventUsd: num(env.MIN_EVENT_USD, 50_000),
    cooldownMs: num(env.COOLDOWN_MIN, 30) * 60_000,
    dataPerTriggerUsd: num(env.DATA_BUDGET_PER_TRIGGER_USD, 0.05),
    dataDailyUsd: num(env.DATA_BUDGET_DAILY_USD, 0.5),
    swapMaxUsd: num(env.SWAP_MAX_USD, 5),
    swapDailyMaxUsd: num(env.SWAP_DAILY_MAX_USD, 20),
    // Uniswap takes up to two decimals; never above 5% whatever the setting says.
    slippagePct: Math.min(5, Math.round(num(env.SLIPPAGE_PCT, 0.5) * 100) / 100),
    quoteMaxAgeMs: num(env.QUOTE_MAX_AGE_SEC, 30, 1) * 1000,
    reviewAfterSec: num(env.REVIEW_AFTER_SEC, 3600, 60),
    llmModel: env.LLM_MODEL || "claude-opus-5-5",
    llmEffort: (["low", "medium", "high", "xhigh", "max"] as const).find((e) => e === env.LLM_EFFORT) ?? "high",
    baseRpc: env.BASE_RPC_URL || "https://base-rpc.publicnode.com",
  };
}

/** JST calendar day, the unit of every daily cap (as the 06:00 purchase counts). */
export const jstDay = (d = new Date()) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
