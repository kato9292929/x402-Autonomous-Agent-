/**
 * The paper strategies' records, apart from every live one:
 *   trading:paper:<combo>:positions   the combo's open positions (one JSON value)
 *   paper_exits                       every paper sale
 *   paper_runs                        every cycle: the data used, each strategy's picks
 *   trading:paper:<chain>:day:<day>   data bought for them that day
 * Nothing here is written to or read from trading:positions:*, select_runs,
 * exit_runs or the perf_* lists, and no public endpoint reads these keys.
 */
import * as state from "../state";
import type { ChainId } from "../chains";
import type { Venue } from "../venue";
import type { ExitReason } from "../select";
import { COMBOS, STOCK_ALL, type Combo, type Entry } from "./config";

export const PAPER_EXITS_KEY = "paper_exits";
export const PAPER_RUNS_KEY = "paper_runs";
const KEEP = 20_000;
export const paperKey = (combo: string) => `trading:paper:${combo}:positions`;
export const paperDayPrefix = (chain: ChainId) => `trading:paper:${chain}`;

/** The live reasons, and the runner's own. */
export type PaperReason = ExitReason | "trailing_stop";

export interface PaperPosition {
  combo: string;
  chain: ChainId;
  token: string;
  symbol: string | null;
  venue: Venue | null;
  /** Raw token units the $25 quote gives. */
  amount: string;
  costUsd: number;
  /** Estimated gas of the buy. */
  gasUsd: number;
  openedAt: string;
  runId: string;
  last: { at: string; valueUsd: number | null; pnlPct: number | null; error?: string | null } | null;
  lockStreak?: number;
  lockedAt?: string | null;
  lockedPct?: number | null;
  /** runner: kept past checkH since then, and the highest value since. */
  runningSince?: string;
  peakUsd?: number;
}

export interface PaperExit {
  combo: string;
  chain: ChainId;
  token: string;
  symbol: string | null;
  runId: string;
  openedAt: string;
  at: string;
  reason: PaperReason;
  costUsd: number;
  /** What the position's quote gave. */
  proceedsUsd: number;
  /** Estimated gas of the buy and the sell. */
  gasUsd: number;
  /** proceeds − cost − gas. */
  pnlUsd: number;
  pnlPct: number;
}

export interface PaperRun {
  id: string;
  at: string;
  chain: ChainId;
  /** Whose data it used: the live cycle's, or bought for the paper strategies. */
  data: "live" | "paper" | "none";
  dataUsd: number;
  bought: string[];
  marketOpen: boolean;
  picks: Array<{ entry: Entry; candidates: string[]; picked: { token: string; symbol: string | null } | null; boughtBy: string[]; note: string | null; excluded: Array<{ symbol: string | null; token: string; reason: string }> }>;
  notes: string[];
  errors: string[];
}

export async function openPositions(combo: string): Promise<PaperPosition[]> {
  const s = await state.getString(paperKey(combo));
  if (!s) return [];
  const v = JSON.parse(s) as unknown;
  return Array.isArray(v) ? (v as PaperPosition[]) : [];
}
export const savePositions = (combo: string, list: PaperPosition[]) => state.setString(paperKey(combo), JSON.stringify(list));
export const recordExit = (x: PaperExit) => state.publish(PAPER_EXITS_KEY, x, KEEP);
export const recordRun = (r: PaperRun) => state.publish(PAPER_RUNS_KEY, r, KEEP);
export const allExits = () => state.listRange<PaperExit>(PAPER_EXITS_KEY);
export const allRuns = () => state.listRange<PaperRun>(PAPER_RUNS_KEY);

export const BOOKS: Combo[] = [...COMBOS, STOCK_ALL];
