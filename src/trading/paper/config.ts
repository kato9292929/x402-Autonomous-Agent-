/**
 * Paper strategies' settings: config/paper-strategies.json over the defaults.
 *   TRADING_PAPER_STRATEGIES     "false" stops them (nothing is bought for them, nothing reviewed)
 *   TRADING_PAPER_DATA_DAILY_USD 0.5  data bought for them, a day and chain (apart from the live budget)
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type Entry = "flow" | "trend" | "rebound" | "major" | "random" | "claude" | "stock";
export type ExitName = "current" | "short" | "runner" | "stock";
/** An entry sold by one exit rule: "flow-current", …; the stocks have one, "stock". */
export interface Combo {
  id: string;
  entry: Entry;
  exit: ExitName;
}

export interface TokenExit {
  takeProfitPct: number;
  stopLossPct: number;
  lockTriggerPct: number | null;
  lockFloorPct: number | null;
  maxHoldH: number;
}
/** Like current, but a position up minPct or more at checkH is kept until trailPct below its highest value since, maxHoldH at the latest. */
export interface RunnerExit extends TokenExit {
  checkH: number;
  minPct: number;
  trailPct: number;
}

export interface PaperConfig {
  virtualUsd: number;
  buyUsd: number;
  maxPositions: number;
  gasUsdPerSwap: { base: number; solana: number };
  entries: { flow: { minNetflow24hUsd: number }; trend: { maxH24Pct: number }; rebound: { maxH24Pct: number }; major: { minH24Pct: number }; maxRoundTripsTried: number };
  exits: { current: TokenExit; short: TokenExit; runner: RunnerExit; stock: { takeProfitPct: number; stopLossPct: number; maxHoldTradingDays: number } };
  review: { slowEveryMin: number; slowForMin: number; slowTokensPerChain: number };
  minSells: number;
}

export const DEFAULT_PAPER: PaperConfig = {
  virtualUsd: 200,
  buyUsd: 25,
  maxPositions: 8,
  gasUsdPerSwap: { base: 0.003, solana: 0.0007 },
  entries: { flow: { minNetflow24hUsd: 25_000 }, trend: { maxH24Pct: 30 }, rebound: { maxH24Pct: -8 }, major: { minH24Pct: 2 }, maxRoundTripsTried: 5 },
  exits: {
    current: { takeProfitPct: 20, stopLossPct: 5, lockTriggerPct: 10, lockFloorPct: 5, maxHoldH: 48 },
    short: { takeProfitPct: 5, stopLossPct: 5, lockTriggerPct: null, lockFloorPct: null, maxHoldH: 12 },
    runner: { takeProfitPct: 20, stopLossPct: 5, lockTriggerPct: 10, lockFloorPct: 5, maxHoldH: 168, checkH: 48, minPct: 2, trailPct: 5 },
    stock: { takeProfitPct: 5, stopLossPct: 3, maxHoldTradingDays: 5 },
  },
  review: { slowEveryMin: 15, slowForMin: 120, slowTokensPerChain: 40 },
  minSells: 20,
};

/** Deep merge of plain objects; keys starting with "_" are notes. */
function merge<T>(a: T, b: unknown): T {
  if (!b || typeof b !== "object" || Array.isArray(b) || !a || typeof a !== "object") return (b === undefined ? a : b) as T;
  const out = { ...(a as object) } as Record<string, unknown>;
  for (const [k, v] of Object.entries(b)) if (!k.startsWith("_")) out[k] = merge(out[k], v);
  return out as T;
}

export function paperConfig(): PaperConfig {
  try {
    return merge(DEFAULT_PAPER, JSON.parse(fs.readFileSync(path.join(process.cwd(), "config", "paper-strategies.json"), "utf8")));
  } catch {
    return DEFAULT_PAPER;
  }
}

export const paperOn = (env: Record<string, string | undefined> = process.env) => env.TRADING_PAPER_STRATEGIES !== "false";
export const paperDataDailyUsd = (env: Record<string, string | undefined> = process.env) => {
  const n = Number(env.TRADING_PAPER_DATA_DAILY_USD);
  return env.TRADING_PAPER_DATA_DAILY_USD?.trim() && Number.isFinite(n) && n >= 0 ? n : 0.5;
};

export const TOKEN_ENTRIES: Entry[] = ["flow", "trend", "rebound", "major", "random", "claude"];
/** The 19: six entries sold three ways, and the stocks. */
export const COMBOS: Combo[] = [
  ...TOKEN_ENTRIES.flatMap((entry) => (["current", "short", "runner"] as const).map((exit) => ({ id: `${entry}-${exit}`, entry, exit }))),
  { id: "stock", entry: "stock", exit: "stock" },
];
/** Every eligible stock bought whenever "stock" buys one: what "stock" is compared with. Not one of the 19. */
export const STOCK_ALL: Combo = { id: "stock-all", entry: "stock", exit: "stock" };
