/**
 * Settings of Autonomous Trading (the event-driven part of AA, on Railway).
 * All from the environment; secrets (Circle, Upstash, Uniswap, Anthropic) are
 * Railway variables and never in the repository.
 *
 *   TRADING_DRY_RUN            "false" sends swaps; anything else stops after the
 *                              quote, the Permit2 signature and /swap (default)
 *   TRADING_WATCH_POOLS        watched Uniswap v3 USDC/WETH pools on Base, comma separated
 *   TRADING_MIN_EVENT_USD      50000      TRADING_COOLDOWN_MIN        30
 *   TRADING_DATA_PER_TRIGGER_USD 0.05     TRADING_DATA_DAILY_USD      2 (per chain; 0.5 until 2026-12-27:
 *                              Nansen for every candidate given to Claude, and its tracked traders and netflow again)
 *   TRADING_SWAP_MAX_USD       5          TRADING_SWAP_DAILY_MAX_USD  20
 *   TRADING_SLIPPAGE_PCT       0.5        TRADING_QUOTE_MAX_AGE_SEC   30
 *   TRADING_REVIEW_AFTER_SEC   3600
 *   TRADING_RESERVE_USDC       5    USDC kept in the wallet (10 before 2026-12-29, for the 06:00 purchases):
 *                                   no data purchase or buy swap may take it below this
 *   TRADING_EDINET_RESERVE_USDC 1   Solana USDC below which EDINET402 is not bought (2026-12-30;
 *                                   everything else on Solana keeps TRADING_SOL_RESERVE_USDC)
 *   TRADING_LLM_MODEL          claude-opus-5-5   TRADING_LLM_EFFORT  medium
 *   TRADING_WATCH              "true" turns on the minute watch of the WETH pool's Swap
 *                              logs (V1 trigger; off by default since 2026-12-06)
 *
 * Trending selection (V2, 2026-12-06): every TRADING_SELECT_EVERY_MIN the agent
 * buys CoinGecko's Base trending pools, filters them in code, checks each can
 * be sold back, buys token info for the top few, and Claude picks 0 or 1 to
 * buy. Positions are reviewed every TRADING_EXIT_EVERY_MIN and sold in code.
 *   TRADING_SELECT             "false" stops the select cycle
 *   TRADING_TRENDING           "false" leaves CoinGecko's trending tokens out (on again since 2026-12-23;
 *                              2026-12-22 to 23 it was off: tokenized stocks only). Only tokenized stocks
 *                              wait for the US market: the rest are candidates around the clock
 *   TRADING_MAJORS             "false" leaves the major tokens out (MAJOR_TOKENS below: ranked each cycle
 *                              by CoinGecko's market cap, the top TRADING_MAJORS_TOP (3) go through the
 *                              same filters and round trip as a trending token)
 *   TRADING_SELECT_EVERY_MIN   180     TRADING_EXIT_EVERY_MIN      5
 *   TRADING_MIN_RESERVE_USD    100000  pool liquidity (reserve_in_usd)
 *   TRADING_MIN_VOLUME_24H_USD 50000   TRADING_MIN_POOL_AGE_H      24
 *   TRADING_MAX_SUS_REPORTS    0       CoinGecko community "suspicious" reports
 *   TRADING_DROP_STABLECOINS   "false" keeps USD stablecoins (price $1 ± 3%, |24h| < 1%)
 *   TRADING_SELL_TEST_USD      5       TRADING_MAX_ROUND_TRIP_LOSS_PCT 1.5
 *   TRADING_TOKEN_INFO_TOP     3       candidates whose token info is bought
 *   TRADING_STOCK_TOKENS       the 10 base.org/stocks tokens (comma-separated
 *                              addresses; "none" leaves stocks out)
 *   TRADING_DATA_PER_SELECT_USD 0.30  (CoinGecko and Nansen in one cycle; 0.05 before Nansen)
 *   TRADING_BUY_MAX_USD        50      per buy
 *   TRADING_HELD_MAX_USD       100     cost of all open positions together, Base and
 *                                      Solana counted as one (2026-12-16)
 *   TRADING_MAX_TOKENS         4       open positions at once, both chains together
 *   TRADING_RESERVE_ETH        0.0003  ETH kept on Base for gas: no buy below it
 *   TRADING_TOKEN_SLIPPAGE_PCT 1
 *   TRADING_TAKE_PROFIT_PCT    20      TRADING_STOP_LOSS_PCT       5 (10 before 2026-12-28)
 *   TRADING_LOCK_TRIGGER_PCT   10      TRADING_LOCK_FLOOR_PCT      5
 *                                      once up the trigger in two quotes in a row, sold at
 *                                      the floor or below (not tokenized stocks)
 *   TRADING_MAX_HOLD_H         48
 *   Tokenized stocks (base.org/stocks and any Coinbase Tokenized Stock in the
 *   trending list) are bought only while the US market is open, and exit on
 *   their own rules; while the market is closed only the stop loss applies:
 *   TRADING_STOCK_TAKE_PROFIT_PCT 5   TRADING_STOCK_STOP_LOSS_PCT 3
 *   TRADING_STOCK_MAX_HOLD_DAYS   5   (US trading days)
 *   TRADING_MARKET_HOLIDAYS       extra closed dates, YYYY-MM-DD comma-separated
 *
 * Chains (2026-12-07): TRADING_CHAINS "base,solana" (default) runs the same
 * select cycle on each. Solana: data paid from the Circle Solana wallet (7PVT…),
 * swaps on Jupiter, its own reserve:
 *   TRADING_SOL_DRY_RUN      "false" sends Solana swaps; unset follows TRADING_DRY_RUN
 *   TRADING_SOL_RESERVE_USDC 5   TRADING_SOL_RESERVE_SOL 0.05
 *   TRADING_SOL_MAX_ROUND_TRIP_LOSS_PCT 1.5   TRADING_SOL_SLIPPAGE_PCT 1
 *   TRADING_SOL_STOCKS "true" adds Backed's xStocks (off until eligibility is confirmed)
 *   TRADING_SOL_STOCK_TOP 10   the most liquid xStocks considered
 *   SOLANA_RPC_URL (else the public endpoint), JUPITER_API_KEY (optional, free)
 *   TRADING_TRIGGER_TOKEN      Bearer token of POST /api/trading/trigger
 *   UNISWAP_API_KEY, ANTHROPIC_API_KEY
 *   CIRCLE_EVM_WALLET_ID / CIRCLE_EVM_WALLET_ADDRESS   the one wallet (x402 and swaps)
 *
 * Morpho (2026-12-23, Base only): USDC the agent is not using waits in one Morpho
 * USDC vault, fixed in config/morpho.json (deposits and withdrawals only, never a borrow).
 *   TRADING_MORPHO             "false" stops the deposits (withdrawals before a buy still run)
 *   TRADING_MORPHO_MIN_USD     1   no deposit below this, nor below the gas it would cost
 *
 * Candidates for Claude (2026-12-24): after every filter and round trip, at most
 *   TRADING_CLAUDE_MAX_CANDIDATES (5) are given to Claude, chosen in code (rank.ts):
 *   not the same as a held position, by 24h volume ÷ liquidity, the best of each source first.
 *   Nansen and EDINET402 are bought only for those.
 *   TRADING_SURGE_DEPRIORITIZE_PCT (30): a token already up this much in 24h goes after the rest.
 */

/** base.org/stocks, 2026-12-07 (+ ANTc, 2026-12-22). */
export const STOCK_TOKENS: Array<{ address: string; symbol: string }> = [
  { address: "0xb200000000000000000000ab99cfa739e253872b", symbol: "MSFTc" },
  { address: "0xb2000000000000000000001e800a7f5189430cd0", symbol: "TSLAc" },
  { address: "0xb2000000000000000000002d0ba3164cc74f58b7", symbol: "GOOGLc" },
  { address: "0xb200000000000000000000397293cb8cda9a10c5", symbol: "SNDKc" },
  { address: "0xb2000000000000000000004884b426556b92883d", symbol: "MSTRc" },
  { address: "0xb20000000000000000000078ee7ce2fe4908108c", symbol: "NVDAc" },
  { address: "0xb2000000000000000000007b9fcbd005511acbd5", symbol: "SPCXc" },
  { address: "0xb2000000000000000000008bc8786b856e61707c", symbol: "METAc" },
  { address: "0xb200000000000000000000c2e324d24d7eecd1fb", symbol: "AAPLc" },
  { address: "0xb200000000000000000000d9192b6b456483c2e8", symbol: "AMZNc" },
  // Seen as a candidate only through the trending list (2026-12-21); listed so it stays one with trending off.
  { address: "0xb20000000000000000000016e38fd364d271ba28", symbol: "ANTc" },
];
/**
 * Major tokens (2026-12-23): candidates next to the trending list, ranked every cycle by
 * CoinGecko's market cap (one token_price call); the top few get token info and the same
 * filters and round trip as a trending token. Addresses checked on GeckoTerminal 2026-12-23.
 * Native SOL is left out (Solana's fee reserve is SOL), and so are stablecoins.
 */
export const MAJOR_TOKENS: Record<"base" | "solana", Array<{ address: string; symbol: string }>> = {
  base: [
    { address: "0x4200000000000000000000000000000000000006", symbol: "WETH" },
    { address: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", symbol: "cbBTC" },
    { address: "0xbaa5cc21fd487b8fcc2f632f3f4e8d37262a0842", symbol: "MORPHO" },
    { address: "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b", symbol: "VIRTUAL" },
    { address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", symbol: "AERO" },
  ],
  solana: [
    { address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP" },
    { address: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", symbol: "RAY" },
    { address: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", symbol: "PYTH" },
    { address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "BONK" },
    { address: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", symbol: "WIF" },
    { address: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", symbol: "JTO" },
  ],
};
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
  /** Solana USDC kept when EDINET402 is bought (cents a day, and it takes Solana USDC only). */
  edinetReserveUsdc: number;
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
  /** ETH kept on Base for gas (0: not checked). */
  reserveEth: number;
  baseRpc: string;
  /** V1: the WETH pool's Swap-log watcher. Off unless TRADING_WATCH=true. */
  watch: boolean;
  /** V2: trending selection. */
  select: boolean;
  /** Trending tokens as candidates (TRADING_TRENDING=false: left out). */
  trending: boolean;
  /** Major tokens as candidates, and how many of them (by CoinGecko's market cap) a cycle checks. */
  majors: boolean;
  majorTop: number;
  majorTokens: typeof MAJOR_TOKENS;
  /** Idle USDC in Morpho (Base). */
  morpho: { enabled: boolean; minUsd: number };
  /** The most candidates Claude is given in one cycle (rank.ts chooses them). */
  claudeMaxCandidates: number;
  /** A token up this much or more in 24h goes after the other candidates (not left out). */
  surgeDeprioritizePct: number;
  /** A buy must cite a value that is not a price (Nansen or EDINET402); TRADING_CITE_NONPRICE=false drops it. */
  citeNonPrice: boolean;
  selectEveryMs: number;
  exitEveryMs: number;
  filters: {
    minReserveUsd: number;
    minVolume24hUsd: number;
    minPoolAgeH: number;
    /** Drop USD stablecoins (price within $1 ± 3%, |24h change| < 1%): they cannot meet the exit rules. */
    dropStablecoins: boolean;
    maxSusReports: number;
    sellTestUsd: number;
    maxRoundTripLossPct: number;
  };
  tokenInfoTop: number;
  /** Tokenized stocks considered every cycle (base.org/stocks). */
  stockTokens: Array<{ address: string; symbol: string }>;
  dataPerSelectUsd: number;
  buyMaxUsd: number;
  heldMaxUsd: number;
  maxTokens: number;
  tokenSlippagePct: number;
  takeProfitPct: number;
  stopLossPct: number;
  /** Profit lock: once a position is up the trigger in two quotes in a row, it is sold at the floor or below. */
  lockTriggerPct: number;
  lockFloorPct: number;
  maxHoldMs: number;
  stockTakeProfitPct: number;
  stockStopLossPct: number;
  /** US trading days. */
  stockMaxHoldDays: number;
  /** Chains that run the select cycle. */
  chains: Array<"base" | "solana">;
  solana: {
    /** Solana's own dry-run switch (unset: TRADING_DRY_RUN). */
    dryRun: boolean;
    reserveUsdc: number;
    reserveSol: number;
    maxRoundTripLossPct: number;
    slippagePct: number;
    stocks: boolean;
    stockTop: number;
    rpc: string;
  };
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
    dataDailyUsd: num(env.TRADING_DATA_DAILY_USD, 2),
    swapMaxUsd: num(env.TRADING_SWAP_MAX_USD, 5),
    swapDailyMaxUsd: num(env.TRADING_SWAP_DAILY_MAX_USD, 20),
    // Uniswap takes up to two decimals; never above 5% whatever the setting says.
    slippagePct: Math.min(5, Math.round(num(env.TRADING_SLIPPAGE_PCT, 0.5) * 100) / 100),
    quoteMaxAgeMs: num(env.TRADING_QUOTE_MAX_AGE_SEC, 30, 1) * 1000,
    reviewAfterSec: num(env.TRADING_REVIEW_AFTER_SEC, 3600, 60),
    llmModel: env.TRADING_LLM_MODEL || "claude-opus-5-5",
    llmEffort: (["low", "medium", "high", "xhigh", "max"] as const).find((e) => e === env.TRADING_LLM_EFFORT) ?? "medium",
    reserveUsdc: num(env.TRADING_RESERVE_USDC, 5),
    edinetReserveUsdc: num(env.TRADING_EDINET_RESERVE_USDC, 1),
    reserveEth: num(env.TRADING_RESERVE_ETH, 0.0003),
    baseRpc: env.BASE_RPC_URL || "https://base-rpc.publicnode.com",
    watch: env.TRADING_WATCH === "true",
    select: env.TRADING_SELECT !== "false",
    trending: env.TRADING_TRENDING !== "false",
    majors: env.TRADING_MAJORS !== "false",
    majorTop: Math.floor(num(env.TRADING_MAJORS_TOP, 3, 0)),
    majorTokens: MAJOR_TOKENS,
    morpho: { enabled: env.TRADING_MORPHO !== "false", minUsd: num(env.TRADING_MORPHO_MIN_USD, 1, 0) },
    claudeMaxCandidates: Math.max(1, Math.floor(num(env.TRADING_CLAUDE_MAX_CANDIDATES, 5, 1))),
    surgeDeprioritizePct: num(env.TRADING_SURGE_DEPRIORITIZE_PCT, 30, 0),
    citeNonPrice: env.TRADING_CITE_NONPRICE !== "false",
    selectEveryMs: num(env.TRADING_SELECT_EVERY_MIN, 180, 5) * 60_000,
    exitEveryMs: num(env.TRADING_EXIT_EVERY_MIN, 5, 1) * 60_000,
    filters: {
      minReserveUsd: num(env.TRADING_MIN_RESERVE_USD, 100_000),
      minVolume24hUsd: num(env.TRADING_MIN_VOLUME_24H_USD, 50_000),
      minPoolAgeH: num(env.TRADING_MIN_POOL_AGE_H, 24),
      dropStablecoins: env.TRADING_DROP_STABLECOINS !== "false",
      maxSusReports: num(env.TRADING_MAX_SUS_REPORTS, 0),
      sellTestUsd: num(env.TRADING_SELL_TEST_USD, 5, 0.5),
      maxRoundTripLossPct: num(env.TRADING_MAX_ROUND_TRIP_LOSS_PCT, 1.5),
    },
    tokenInfoTop: Math.floor(num(env.TRADING_TOKEN_INFO_TOP, 3, 0)),
    stockTokens:
      env.TRADING_STOCK_TOKENS === undefined
        ? STOCK_TOKENS
        : env.TRADING_STOCK_TOKENS.trim().toLowerCase() === "none"
          ? []
          : env.TRADING_STOCK_TOKENS.split(",")
              .map((s) => s.trim().toLowerCase())
              .filter((s) => /^0x[0-9a-f]{40}$/.test(s))
              .map((address) => ({ address, symbol: STOCK_TOKENS.find((t) => t.address === address)?.symbol ?? address.slice(0, 10) })),
    dataPerSelectUsd: num(env.TRADING_DATA_PER_SELECT_USD, 0.3),
    buyMaxUsd: num(env.TRADING_BUY_MAX_USD, 50),
    heldMaxUsd: num(env.TRADING_HELD_MAX_USD, 100),
    maxTokens: Math.floor(num(env.TRADING_MAX_TOKENS, 4)),
    tokenSlippagePct: Math.min(5, Math.round(num(env.TRADING_TOKEN_SLIPPAGE_PCT, 1) * 100) / 100),
    takeProfitPct: num(env.TRADING_TAKE_PROFIT_PCT, 20),
    stopLossPct: num(env.TRADING_STOP_LOSS_PCT, 5),
    lockTriggerPct: num(env.TRADING_LOCK_TRIGGER_PCT, 10),
    lockFloorPct: num(env.TRADING_LOCK_FLOOR_PCT, 5),
    maxHoldMs: num(env.TRADING_MAX_HOLD_H, 48, 0.1) * 3_600_000,
    stockTakeProfitPct: num(env.TRADING_STOCK_TAKE_PROFIT_PCT, 5),
    stockStopLossPct: num(env.TRADING_STOCK_STOP_LOSS_PCT, 3),
    stockMaxHoldDays: Math.max(1, Math.floor(num(env.TRADING_STOCK_MAX_HOLD_DAYS, 5, 1))),
    chains: (() => {
      const want = (env.TRADING_CHAINS ?? "base,solana").split(",").map((s) => s.trim().toLowerCase());
      const out = (["base", "solana"] as const).filter((c) => want.includes(c));
      return out.length ? [...out] : ["base"];
    })(),
    solana: {
      dryRun: env.TRADING_SOL_DRY_RUN === undefined ? env.TRADING_DRY_RUN !== "false" : env.TRADING_SOL_DRY_RUN !== "false",
      reserveUsdc: num(env.TRADING_SOL_RESERVE_USDC, 5),
      reserveSol: num(env.TRADING_SOL_RESERVE_SOL, 0.05),
      maxRoundTripLossPct: num(env.TRADING_SOL_MAX_ROUND_TRIP_LOSS_PCT, 1.5),
      slippagePct: Math.min(5, Math.round(num(env.TRADING_SOL_SLIPPAGE_PCT, 1) * 100) / 100),
      stocks: env.TRADING_SOL_STOCKS === "true",
      stockTop: Math.max(1, Math.floor(num(env.TRADING_SOL_STOCK_TOP, 10, 1))),
      rpc: env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
    },
  };
}

/** JST calendar day, the unit of every daily cap (as the 06:00 purchase counts). */
export const jstDay = (d = new Date()) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
