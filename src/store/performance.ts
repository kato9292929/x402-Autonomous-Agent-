/**
 * Autonomous Trading's track record (aa.x402jp.com Trading → 運用成績, and
 * GET /api/trading/performance), counted from one start: the moment the $50 /
 * $100 caps went live (TRADING_PERFORMANCE_SINCE, else the time the agent
 * stored in Upstash `trading:performance:since` on its first live cycle with
 * those caps). Nothing before it is mixed in: earlier live trades are
 * summed apart, dry runs are left out.
 *
 * One trade = one live buy (a select run with a position) and, once sold, its
 * exit run. Kinds: Base tokenized stocks (base.org/stocks), Solana xStocks, and
 * trending tokens (anything else). A trade is autonomous when Claude chose it,
 * manual when it was forced by a request; the two are counted apart.
 *
 *   realized    proceeds − cost of each sold position
 *   unrealized  each open position's last quote back to USDC (the exit review's
 *               sell quote, refreshed every 5 minutes) − its cost
 *   costs       the x402 data and the Claude call of every live select cycle
 *               since the start, and the gas of every live buy and sell
 *   net         realized + unrealized − data − Claude − gas
 *
 * Only public facts: addresses, tx hashes, amounts, Claude's stated reason. No
 * key, token or internal URL.
 */
import { claudeCostUsd } from "./event-ledger";
import type { ExitRunRecord, PositionRecord, SelectRunRecord } from "./event-store";

export type TradeKind = "base_stock" | "xstock" | "trending";
export type Chain = "base" | "solana";
/** Where the candidate came from: the trending list, the tokenized stocks, the tracked traders (Nansen), Smart Money netflow (Nansen), a manual request. */
/** Where a trade came from: stocks = tokenized stocks on Base, xstocks = Backed's xStocks on Solana. */
export type TradeSource = "trending" | "major" | "stocks" | "xstocks" | "tracked" | "netflow" | "manual";

export interface Trade {
  id: string;
  chain: Chain;
  kind: TradeKind;
  /** Chosen by Claude (false: forced by a manual request). */
  autonomous: boolean;
  source: TradeSource;
  /** Claude listed Nansen data among what its decision rested on. */
  usedNansen: boolean;
  /** Claude listed EDINET402's SEC filings among what its decision rested on. */
  usedEdinet: boolean;
  symbol: string | null;
  token: string;
  boughtAt: string;
  buyUsd: number;
  buyTx: string | null;
  buyTxUrl: string | null;
  status: "open" | "closed";
  soldAt: string | null;
  sellUsd: number | null;
  sellTx: string | null;
  sellTxUrl: string | null;
  exitReason: string | null;
  /** Realized (closed) or unrealized at the last quote (open); null when an open position has no quote. */
  pnlUsd: number | null;
  pnlPct: number | null;
  gasUsd: number;
  /** Claude's reason, shortened (manual: says so). */
  reason: string;
  /** Claude's claims and the data each rests on: seller, field, value, and the payment that bought it. */
  claims: Array<{ claim: string; citations: Array<{ id: string; value: string }> }>;
  evidence: Array<{ id: string; cited: string; stored: unknown; seller: string | null; endpoint: string | null; tx: string | null; paid: string | null; usd: number | null }>;
}

/** A decision Claude made that bought nothing: none, or refused (caps, citation check). */
export interface Declined {
  id: string;
  at: string;
  chain: Chain;
  action: string;
  symbol: string | null;
  reason: string;
  claims: Trade["claims"];
  evidence: Trade["evidence"];
  citationCheck: { retried: boolean; result: string; failures: Array<{ kind: string; detail: string }> } | null;
}

export interface Tally {
  trades: number;
  closed: number;
  open: number;
  wins: number;
  losses: number;
  boughtUsd: number;
  realizedUsd: number;
  unrealizedUsd: number;
  /** Open positions without a quote (their unrealized is not counted). */
  unquoted: number;
}

export interface Costs {
  cycles: number;
  /** Cycles in which Claude was asked. */
  decisions: number;
  dataUsd: number;
  claudeUsd: number;
  gasUsd: number;
  /** The data per seller (CoinGecko, Nansen, …). */
  dataBySellerUsd: Record<string, number>;
}

export interface Performance {
  since: string | null;
  started: boolean;
  generatedAt: string;
  /** The trades' P&L: realized + unrealized (the costs of the trial are counted apart, under totals). */
  tradingPnlUsd: number;
  caps: { buyMaxUsd: number; heldMaxUsd: number; maxTokens: number } | null;
  /** netUsd = realized + unrealized + Morpho's interest − data − Claude − gas (Morpho's gas included). */
  totals: Tally & Costs & { netUsd: number; costPerDecisionUsd: number | null; pnlPerTradeUsd: number | null; morphoInterestUsd: number };
  /** Idle Base USDC in Morpho: put in, taken out, the value now and the interest (value − what is still in). */
  morpho: MorphoSummary | null;
  /** Claude's cost and the data per cycle, by JST day and chain (oldest first): how the candidate limit shows. */
  perCycle: Array<{ day: string; chain: Chain; cycles: number; decisions: number; claudeUsd: number; dataUsd: number; claudePerDecisionUsd: number | null; dataPerDecisionUsd: number | null; candidatesGiven: number | null; inputTokensPerDecision: number | null; retried: number; retryRate: number | null }>;
  autonomous: Tally;
  manual: Tally;
  byChainKind: Array<{ chain: Chain; kind: TradeKind } & Tally>;
  bySource: Array<{ source: TradeSource } & Tally>;
  /** Trades whose buy rested on Nansen's data / on EDINET402's SEC filings (Claude's used_data). */
  byEvidence: { nansen: Tally; edinet: Tally };
  /** Claude's decisions that bought nothing (latest first, at most 50). */
  declined: Declined[];
  /** The citation check: answers that failed it the first time, the second time (not bought), and why. */
  citationFailures: { decisions: number; firstAttempt: number; secondAttempt: number; byKind: Record<string, number> };
  costsByChain: Record<Chain, Costs>;
  trades: Trade[];
  /** Live trades before the start, summed apart (dry runs are not counted anywhere here). */
  earlier: { trades: number; realizedUsd: number; note: string };
}

export interface MorphoSummary {
  vault: { address: string; name: string; curator?: string } | null;
  depositedUsd: number;
  withdrawnUsd: number;
  assetsUsd: number | null;
  interestUsd: number | null;
  gasUsd: number;
  apy: number | null;
  apyAt: string | null;
  moves: number;
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const chainOf = (c: string | undefined): Chain => (c === "solana" ? "solana" : "base");
const txUrl = (chain: Chain, tx: string | null | undefined) => (!tx ? null : chain === "solana" ? `https://solscan.io/tx/${tx}` : `https://basescan.org/tx/${tx}`);
const emptyTally = (): Tally => ({ trades: 0, closed: 0, open: 0, wins: 0, losses: 0, boughtUsd: 0, realizedUsd: 0, unrealizedUsd: 0, unquoted: 0 });
const emptyCosts = (): Costs => ({ cycles: 0, decisions: 0, dataUsd: 0, claudeUsd: 0, gasUsd: 0, dataBySellerUsd: {} });
const addSellers = (to: Record<string, number>, from: Record<string, number>) => {
  for (const [k, v] of Object.entries(from)) to[k] = r6((to[k] ?? 0) + v);
};

function shorten(s: string, n = 220): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return (end > n * 0.5 ? cut.slice(0, end + 1) : cut.trimEnd() + "…").trim();
}

function add(t: Tally, x: Trade): void {
  t.trades++;
  t.boughtUsd += x.buyUsd;
  if (x.status === "closed") {
    t.closed++;
    t.realizedUsd += x.pnlUsd ?? 0;
    if ((x.pnlUsd ?? 0) > 0) t.wins++;
    else if ((x.pnlUsd ?? 0) < 0) t.losses++;
  } else {
    t.open++;
    if (x.pnlUsd === null) t.unquoted++;
    else t.unrealizedUsd += x.pnlUsd;
  }
}

const round = <T extends object>(o: T): T => {
  for (const [k, v] of Object.entries(o)) if (typeof v === "number" && /Usd$/.test(k)) (o as any)[k] = r6(v);
  return o;
};

export function buildPerformance(input: {
  selects: SelectRunRecord[];
  exits: ExitRunRecord[];
  positions: PositionRecord[];
  since: string | null;
  caps?: Performance["caps"];
  now?: Date;
  morpho?: MorphoSummary | null;
}): Performance {
  const since = input.since;
  const inWindow = (at: string) => since !== null && at >= since;
  const live = input.selects.filter((r) => !r.dryRun);
  const exitByRun = new Map<string, ExitRunRecord>();
  for (const x of input.exits) if (!x.dryRun && x.realizedUsd !== null && x.position?.runId) exitByRun.set(x.position.runId, x);
  const openByRun = new Map<string, PositionRecord>();
  for (const p of input.positions) if (!p.dryRun) openByRun.set(p.runId, p);

  const trades: Trade[] = [];
  const earlier = { trades: 0, realizedUsd: 0 };
  const costsByChain: Record<Chain, Costs> = { base: emptyCosts(), solana: emptyCosts() };
  const perCycle = new Map<string, Performance["perCycle"][number] & { dataOfDecisions: number; given: number; givenN: number; inputTokens: number }>();

  for (const r of live) {
    const chain = chainOf(r.chain);
    if (inWindow(r.at)) {
      const c = costsByChain[chain];
      c.cycles++;
      if (r.decision?.llm) c.decisions++;
      const data = (r.research?.spentUsd ?? 0) + (r.research?.pendingUsd ?? 0);
      c.dataUsd += data;
      const day = new Date(Date.parse(r.at) + 9 * 3_600_000).toISOString().slice(0, 10);
      const k = `${day}|${chain}`;
      if (!perCycle.has(k)) perCycle.set(k, { day, chain, cycles: 0, decisions: 0, claudeUsd: 0, dataUsd: 0, claudePerDecisionUsd: null, dataPerDecisionUsd: null, candidatesGiven: null, inputTokensPerDecision: null, retried: 0, retryRate: null, dataOfDecisions: 0, given: 0, givenN: 0, inputTokens: 0 });
      const g = perCycle.get(k)!;
      g.cycles++;
      g.dataUsd += data;
      if (r.decision?.llm) {
        g.decisions++;
        g.claudeUsd += claudeCostUsd(r.decision.llm) ?? 0;
        g.dataOfDecisions += data;
        g.inputTokens += r.decision.llm.usage?.inputTokens ?? 0;
        if ((r.decision as { citationCheck?: { retried?: boolean } }).citationCheck?.retried) g.retried++;
        const given = (r as { ranking?: { given: unknown[] } | null }).ranking?.given.length ?? (r as { candidates?: unknown[] }).candidates?.length;
        if (given !== undefined) {
          g.given += given;
          g.givenN++;
        }
      }
      // Cycles before the split was recorded bought from CoinGecko only.
      addSellers(c.dataBySellerUsd, r.research?.bySellerUsd ?? (data ? { CoinGecko: data } : {}));
      c.claudeUsd += claudeCostUsd(r.decision?.llm) ?? 0;
      if (r.position || r.swap) c.gasUsd += r.gasUsd ?? 0; // a failed live buy still paid its gas
    }
    const p = r.position;
    if (!p) continue;
    const x = exitByRun.get(r.id) ?? null;
    if (!inWindow(r.at)) {
      earlier.trades++;
      earlier.realizedUsd += x?.realizedUsd ?? 0;
      continue;
    }
    if (x) costsByChain[chain].gasUsd += x.gasUsd ?? 0;
    const open = x ? null : openByRun.get(r.id) ?? p;
    const autonomous = !(r.plan?.forced || p.source === "manual" || (p as { forced?: boolean }).forced || r.manual);
    const kind: TradeKind = p.stock ? (chain === "solana" ? "xstock" : "base_stock") : "trending";
    const source: TradeSource = !autonomous ? "manual" : p.source === "stocks" || p.stock ? (chain === "solana" ? "xstocks" : "stocks") : p.source === "tracked" || p.source === "netflow" || p.source === "major" ? p.source : "trending";
    const value = open?.last?.valueUsd ?? null;
    const pnlUsd = x ? x.realizedUsd : value === null || value === undefined ? null : value - p.costUsd;
    trades.push({
      id: r.id,
      chain,
      kind,
      autonomous,
      source,
      usedNansen: !!(r.decision as { usedNansen?: boolean } | undefined)?.usedNansen,
      usedEdinet: !!(r.decision as { usedEdinet?: boolean } | undefined)?.usedEdinet,
      symbol: p.symbol,
      token: p.token,
      boughtAt: p.openedAt ?? r.at,
      buyUsd: r6(p.costUsd),
      buyTx: r.swap?.circle?.txHash ?? null,
      buyTxUrl: txUrl(chain, r.swap?.circle?.txHash),
      status: x ? "closed" : "open",
      soldAt: x?.at ?? null,
      sellUsd: x?.proceedsUsd ?? null,
      sellTx: x?.swap?.circle?.txHash ?? null,
      sellTxUrl: txUrl(chain, x?.swap?.circle?.txHash),
      exitReason: x?.reason ?? null,
      pnlUsd: pnlUsd === null ? null : r6(pnlUsd),
      pnlPct: pnlUsd === null || !p.costUsd ? null : Math.round((pnlUsd / p.costUsd) * 10_000) / 100,
      gasUsd: r6((r.gasUsd ?? 0) + (x?.gasUsd ?? 0)),
      reason: autonomous ? shorten(r.decision?.reason ?? "") : "manual (not chosen by Claude)",
      claims: autonomous ? ((r.decision as { claims?: Trade["claims"] }).claims ?? []) : [],
      evidence: autonomous ? ((r.decision as { citations?: Trade["evidence"] }).citations ?? []) : [],
    });
  }
  trades.sort((a, b) => (a.boughtAt < b.boughtAt ? 1 : -1));

  // Claude's decisions since the start: what bought nothing, and the citation check.
  const declined: Declined[] = [];
  const citationFailures = { decisions: 0, firstAttempt: 0, secondAttempt: 0, byKind: {} as Record<string, number> };
  for (const r of live) {
    if (!inWindow(r.at) || !r.decision?.llm) continue;
    const dd = r.decision as typeof r.decision & { claims?: Trade["claims"]; citations?: Trade["evidence"]; citationCheck?: { retried: boolean; result: string; attempts: Array<{ ok: boolean; failures: Array<{ kind: string; detail: string }> }> } };
    const cc = dd.citationCheck;
    if (cc) {
      citationFailures.decisions++; // decisions the check ran on (from PR #92)
      if (cc.attempts[0] && !cc.attempts[0].ok) citationFailures.firstAttempt++;
      if (cc.attempts[1] && !cc.attempts[1].ok) citationFailures.secondAttempt++;
      for (const a of cc.attempts) for (const f of a.failures) citationFailures.byKind[f.kind] = (citationFailures.byKind[f.kind] ?? 0) + 1;
    }
    if (r.position) continue;
    declined.push({
      id: r.id,
      at: r.at,
      chain: chainOf(r.chain),
      action: r.plan?.refused ? `buy refused: ${r.plan.refused}` : cc?.result === "rejected" ? "見送り（引用不一致）" : dd.action,
      symbol: dd.symbol ?? null,
      reason: shorten(dd.reason ?? "", 600),
      claims: dd.claims ?? [],
      evidence: dd.citations ?? [],
      citationCheck: cc ? { retried: cc.retried, result: cc.result, failures: cc.attempts.flatMap((a) => a.failures) } : null,
    });
  }
  declined.sort((a, b) => (a.at < b.at ? 1 : -1));

  const totals = emptyTally();
  const autonomous = emptyTally();
  const manual = emptyTally();
  const groups = new Map<string, { chain: Chain; kind: TradeKind } & Tally>();
  const sources = new Map<TradeSource, { source: TradeSource } & Tally>();
  const evidence = { nansen: emptyTally(), edinet: emptyTally() };
  for (const t of trades) {
    if (t.usedNansen) add(evidence.nansen, t);
    if (t.usedEdinet) add(evidence.edinet, t);
    if (!sources.has(t.source)) sources.set(t.source, { source: t.source, ...emptyTally() });
    add(sources.get(t.source)!, t);
    add(totals, t);
    add(t.autonomous ? autonomous : manual, t);
    const k = `${t.chain}|${t.kind}`;
    if (!groups.has(k)) groups.set(k, { chain: t.chain, kind: t.kind, ...emptyTally() });
    add(groups.get(k)!, t);
  }
  const costs = emptyCosts();
  for (const c of Object.values(costsByChain)) {
    costs.cycles += c.cycles;
    costs.decisions += c.decisions;
    costs.dataUsd += c.dataUsd;
    costs.claudeUsd += c.claudeUsd;
    costs.gasUsd += c.gasUsd;
    addSellers(costs.dataBySellerUsd, c.dataBySellerUsd);
    round(c);
  }
  const mo = input.morpho ?? null;
  const morphoInterestUsd = mo?.interestUsd ?? 0;
  costs.gasUsd += mo?.gasUsd ?? 0;
  costsByChain.base.gasUsd += mo?.gasUsd ?? 0;
  const netUsd = totals.realizedUsd + totals.unrealizedUsd + morphoInterestUsd - costs.dataUsd - costs.claudeUsd - costs.gasUsd;
  const order: Record<string, number> = { "base|base_stock": 0, "base|trending": 1, "solana|xstock": 2, "solana|trending": 3 };
  return {
    since,
    started: since !== null,
    generatedAt: (input.now ?? new Date()).toISOString(),
    tradingPnlUsd: r6(totals.realizedUsd + totals.unrealizedUsd),
    caps: input.caps ?? null,
    totals: round({
      ...totals,
      ...costs,
      netUsd,
      morphoInterestUsd,
      costPerDecisionUsd: costs.decisions ? (costs.dataUsd + costs.claudeUsd) / costs.decisions : null,
      pnlPerTradeUsd: totals.trades ? (totals.realizedUsd + totals.unrealizedUsd) / totals.trades : null,
    }),
    autonomous: round(autonomous),
    manual: round(manual),
    byChainKind: [...groups.values()].map(round).sort((a, b) => (order[`${a.chain}|${a.kind}`] ?? 9) - (order[`${b.chain}|${b.kind}`] ?? 9)),
    bySource: (["stocks", "xstocks", "trending", "major", "tracked", "netflow", "manual"] as TradeSource[]).filter((s) => sources.has(s)).map((s) => round(sources.get(s)!)),
    byEvidence: { nansen: round(evidence.nansen), edinet: round(evidence.edinet) },
    declined: declined.slice(0, 50),
    citationFailures,
    morpho: mo,
    perCycle: [...perCycle.values()]
      .sort((a, b) => (a.day === b.day ? (a.chain < b.chain ? -1 : 1) : a.day < b.day ? -1 : 1))
      .map(({ dataOfDecisions, given, givenN, inputTokens, ...g }) => ({
        ...g,
        claudeUsd: r6(g.claudeUsd),
        dataUsd: r6(g.dataUsd),
        claudePerDecisionUsd: g.decisions ? r6(g.claudeUsd / g.decisions) : null,
        dataPerDecisionUsd: g.decisions ? r6(dataOfDecisions / g.decisions) : null,
        candidatesGiven: givenN ? Math.round((given / givenN) * 10) / 10 : null,
        inputTokensPerDecision: g.decisions ? Math.round(inputTokens / g.decisions) : null,
        retryRate: g.decisions ? Math.round((g.retried / g.decisions) * 1000) / 1000 : null,
      })),
    costsByChain,
    trades,
    earlier: {
      trades: earlier.trades,
      realizedUsd: r6(earlier.realizedUsd),
      note: since ? `live trades before ${since} (the $1 tests and the manual JUP round trip); dry runs are not counted` : "the track record has not started: no live cycle with the new caps yet",
    },
  };
}
