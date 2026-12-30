/** The paper strategies' results, for GET /api/trading/paper (Bearer only; see docs/paper-strategies.md on why). */
import { COMBOS, paperConfig, paperDataDailyUsd, paperOn, STOCK_ALL, TOKEN_ENTRIES, type Combo } from "./config";
import { allExits, allRuns, openPositions, type PaperExit, type PaperPosition } from "./book";

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export interface ComboResult {
  combo: string;
  entry: string;
  exit: string;
  /** realized + unrealized, estimated gas included. */
  pnlUsd: number;
  realizedUsd: number;
  unrealizedUsd: number;
  /** pnlUsd without the best single trade, open or sold (when it made a gain). */
  pnlWithoutBestUsd: number;
  sells: number;
  wins: number;
  losses: number;
  open: number;
  /** Open positions whose last quote failed (valued at the last one that worked). */
  unquoted: number;
  avgPerSellUsd: number | null;
  byReason: Record<string, number>;
  /** What it is compared with: "random" sold the same way (for "stock": every eligible stock). */
  baseline: string | null;
  baselineAvgPerSellUsd: number | null;
  vsBaselineUsd: number | null;
  /** The four conditions; a mark only, nothing is funded by it. */
  conditions: { sells: boolean; positive: boolean; positiveWithoutBest: boolean; aboveBaseline: boolean };
  candidate: boolean;
}

function tally(exits: PaperExit[], open: PaperPosition[], sellGas: { base: number; solana: number }) {
  const realized = exits.reduce((a, x) => a + x.pnlUsd, 0);
  // The gas of the buy is spent; that of the sale is counted when it is sold.
  const openPnl = open.map((p) => (p.last?.valueUsd == null ? -p.gasUsd : p.last.valueUsd - p.costUsd - p.gasUsd - sellGas[p.chain]));
  const unrealized = openPnl.reduce((a, x) => a + x, 0);
  const best = Math.max(0, ...exits.map((x) => x.pnlUsd), ...openPnl);
  const byReason: Record<string, number> = {};
  for (const x of exits) byReason[x.reason] = (byReason[x.reason] ?? 0) + 1;
  return {
    pnlUsd: r6(realized + unrealized),
    realizedUsd: r6(realized),
    unrealizedUsd: r6(unrealized),
    pnlWithoutBestUsd: r6(realized + unrealized - best),
    sells: exits.length,
    wins: exits.filter((x) => x.pnlUsd > 0).length,
    losses: exits.filter((x) => x.pnlUsd <= 0).length,
    open: open.length,
    unquoted: open.filter((p) => p.last?.error).length,
    avgPerSellUsd: exits.length ? r6(realized / exits.length) : null,
    byReason,
  };
}

/** The same buys sold by both: what holding on past 48 hours added. Only pairs both have sold. */
export function runnerVsCurrent(exits: PaperExit[]) {
  return TOKEN_ENTRIES.map((entry) => {
    const key = (x: PaperExit) => `${x.runId}|${x.chain}|${x.token}`;
    const current = new Map(exits.filter((x) => x.combo === `${entry}-current`).map((x) => [key(x), x]));
    const pairs = exits.filter((x) => x.combo === `${entry}-runner` && current.has(key(x))).map((x) => [x.pnlUsd, current.get(key(x))!.pnlUsd]);
    const sum = (i: number) => r6(pairs.reduce((a, p) => a + p[i], 0));
    return { entry, pairs: pairs.length, runnerUsd: sum(0), currentUsd: sum(1), diffUsd: r6(sum(0) - sum(1)) };
  });
}

export function results(exits: PaperExit[], open: Map<string, PaperPosition[]>, cfg = paperConfig()): { combos: ComboResult[]; stockAll: ReturnType<typeof tally> } {
  const of = (id: string) => tally(exits.filter((x) => x.combo === id), open.get(id) ?? [], cfg.gasUsdPerSwap);
  const all = new Map([...COMBOS, STOCK_ALL].map((c) => [c.id, of(c.id)]));
  const baselineOf = (c: Combo) => (c.entry === "random" ? null : c.entry === "stock" ? STOCK_ALL.id : `random-${c.exit}`);
  const combos = COMBOS.map((c) => {
    const t = all.get(c.id)!;
    const baseline = baselineOf(c);
    const base = baseline ? all.get(baseline)!.avgPerSellUsd : null;
    const vs = t.avgPerSellUsd !== null && base !== null ? r6(t.avgPerSellUsd - base) : null;
    const conditions = { sells: t.sells >= cfg.minSells, positive: t.pnlUsd > 0, positiveWithoutBest: t.pnlWithoutBestUsd > 0, aboveBaseline: vs !== null && vs > 0 };
    return { combo: c.id, entry: c.entry, exit: c.exit, ...t, baseline, baselineAvgPerSellUsd: base, vsBaselineUsd: vs, conditions, candidate: Object.values(conditions).every(Boolean) };
  });
  return { combos, stockAll: all.get(STOCK_ALL.id)! };
}

export async function paperReport(runsShown = 10) {
  const cfg = paperConfig();
  const [exits, runs] = await Promise.all([allExits(), allRuns()]);
  const open = new Map(await Promise.all([...COMBOS, STOCK_ALL].map(async (c) => [c.id, await openPositions(c.id)] as const)));
  const { combos, stockAll } = results(exits, open, cfg);
  const data: Record<string, number> = {};
  for (const r of runs) data[r.chain] = r6((data[r.chain] ?? 0) + r.dataUsd);
  return {
    paper: true,
    note: "模擬（実際の資金は使っていない）。実際の売買の損益とは足さない。公開しない（Nansen の再配布の規定）。",
    on: paperOn(),
    generatedAt: new Date().toISOString(),
    since: runs.at(-1)?.at ?? null,
    settings: { virtualUsd: cfg.virtualUsd, buyUsd: cfg.buyUsd, maxPositions: cfg.maxPositions, exits: cfg.exits, gasUsdPerSwap: cfg.gasUsdPerSwap, minSells: cfg.minSells },
    combos,
    runnerVsCurrent: runnerVsCurrent(exits),
    /** Every eligible stock, bought whenever "stock" bought one. */
    stockAll,
    /** Bought for the paper strategies only; not in any P&L above. */
    data: { totalUsd: r6(Object.values(data).reduce((a, x) => a + x, 0)), byChainUsd: data, dailyCapUsd: paperDataDailyUsd() },
    positions: Object.fromEntries([...open].filter(([, l]) => l.length)),
    exits: exits.slice(0, 200),
    runs: runs.slice(0, runsShown),
  };
}
