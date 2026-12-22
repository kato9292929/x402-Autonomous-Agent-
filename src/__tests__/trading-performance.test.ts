/** The track record (運用成績): counted from its start, autonomous and manual apart, by chain and kind. */
process.env.TRADING_NANSEN = "false";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPerformance } from "../store/performance";
import { perfSelect } from "../trading/select";

const SINCE = "2026-12-16T00:00:00.000Z";
const llm = { modelRequested: "claude-opus-5-5", modelServed: "claude-opus-5-5", fallback: false, effort: "medium", stopReason: "end_turn", output: "{}", usage: { inputTokens: 6000, outputTokens: 600 }, error: null, inputChars: 1, inputSha256: "x" };

const sel = (o: { id: string; at: string; chain?: "solana"; dryRun?: boolean; forced?: boolean; position?: any; data?: number; gas?: number; tx?: string; reason?: string; llm?: boolean }) =>
  ({
    kind: "select",
    ...(o.chain ? { chain: o.chain } : {}),
    id: o.id,
    at: o.at,
    day: "d",
    dryRun: !!o.dryRun,
    manual: false,
    research: { considered: 1, bought: [], spentUsd: o.data ?? 0.01, pendingUsd: 0, skipped: [] },
    decision: { action: o.position ? "buy" : "none", token: null, symbol: null, sizeUsd: 0, reason: o.reason ?? "r", usedData: [], unusedData: [], llm: o.llm === false ? null : llm },
    plan: o.position ? { token: o.position.token, symbol: o.position.symbol, usd: o.position.costUsd, refused: null, forced: !!o.forced } : null,
    swap: o.position ? { side: "buy", usd: o.position.costUsd, dryRun: false, circle: { txHash: o.tx ?? "0xbuy", state: "Success" } } : null,
    gasUsd: o.position ? o.gas ?? 0.01 : null,
    position: o.position ?? null,
    notes: [],
    errors: [],
  }) as any;

const pos = (runId: string, o: { token: string; symbol: string; cost: number; stock?: boolean; chain?: "solana"; value?: number | null; source?: string }) => ({
  ...(o.chain ? { chain: o.chain } : {}),
  token: o.token,
  symbol: o.symbol,
  decimals: 18,
  pool: "",
  source: o.source ?? (o.stock ? "stocks" : "trending"),
  stock: !!o.stock,
  dryRun: false,
  amount: "1",
  costUsd: o.cost,
  gasUsd: 0.01,
  openedAt: "",
  runId,
  last: o.value === undefined ? null : { at: "", valueUsd: o.value, pnlPct: null },
});

const exit = (p: any, at: string, proceeds: number, reason: string, tx = "sellTx") =>
  ({ kind: "exit", ...(p.chain ? { chain: p.chain } : {}), id: `${at}-exit`, at, day: "d", dryRun: false, token: p.token, symbol: p.symbol, reason, position: p, valueUsd: proceeds, pnlPct: null, swap: { side: "sell", circle: { txHash: tx, state: "Success" } }, proceedsUsd: proceeds, gasUsd: 0.02, realizedUsd: Math.round((proceeds - p.costUsd) * 1e6) / 1e6, notes: [], errors: [] }) as any;

test("track record: only live runs from the start; stocks, xStocks and trending apart; autonomous and manual apart", () => {
  const msft = { ...pos("s1", { token: "0xb200msft", symbol: "MSFTc", cost: 50, stock: true }), openedAt: "2026-12-16T15:00:00.000Z" };
  const spy = { ...pos("s2", { token: "XsSPY", symbol: "SPYx", cost: 40, stock: true, chain: "solana" }), openedAt: "2026-12-16T16:00:00.000Z" };
  const jup = { ...pos("s3", { token: "JUPy", symbol: "JUP", cost: 1, chain: "solana", source: "manual" }), openedAt: "2026-12-17T01:00:00.000Z" };
  const bonk = { ...pos("s4", { token: "Bonk", symbol: "BONK", cost: 10, chain: "solana", value: 8.5 }), openedAt: "2026-12-17T02:00:00.000Z" };
  const old = pos("s0", { token: "JUPy", symbol: "JUP", cost: 1, chain: "solana" });
  const selects = [
    sel({ id: "s0", at: "2026-12-14T17:41:00.000Z", chain: "solana", forced: true, position: old, llm: false }),
    sel({ id: "dry", at: "2026-12-16T03:00:00.000Z", dryRun: true, position: pos("dry", { token: "0xpaper", symbol: "P", cost: 5 }) }),
    sel({ id: "s1", at: "2026-12-16T15:00:00.000Z", position: msft, reason: "MSFTc tracks Microsoft; the market is open and volume is steady." }),
    sel({ id: "s2", at: "2026-12-16T16:00:00.000Z", chain: "solana", position: spy }),
    sel({ id: "s3", at: "2026-12-17T01:00:00.000Z", chain: "solana", forced: true, position: jup, llm: false }),
    sel({ id: "s4", at: "2026-12-17T02:00:00.000Z", chain: "solana", position: bonk }),
    sel({ id: "n1", at: "2026-12-17T03:00:00.000Z", data: 0.02 }),
  ];
  const exits = [exit(old, "2026-12-14T17:42:00.000Z", 0.997838, "manual"), exit(msft, "2026-12-17T15:00:00.000Z", 52.5, "take_profit", "0xsell"), exit(spy, "2026-12-17T16:00:00.000Z", 38.8, "stop_loss"), exit(jup, "2026-12-17T01:01:00.000Z", 0.99, "manual")];
  const positions = [bonk] as any[];
  const p = buildPerformance({ selects, exits, positions, since: SINCE, caps: { buyMaxUsd: 50, heldMaxUsd: 100, maxTokens: 4 } });

  assert.equal(p.started, true);
  assert.equal(p.trades.length, 4, "the dry run and the trade before the start are left out");
  assert.deepEqual(p.earlier, { trades: 1, realizedUsd: -0.002162, note: p.earlier.note });
  const m = p.trades.find((t) => t.symbol === "MSFTc")!;
  assert.equal(m.kind, "base_stock");
  assert.equal(m.pnlUsd, 2.5);
  assert.equal(m.exitReason, "take_profit");
  assert.equal(m.buyTxUrl, "https://basescan.org/tx/0xbuy");
  assert.equal(m.sellTxUrl, "https://basescan.org/tx/0xsell");
  assert.match(m.reason, /MSFTc tracks Microsoft/);
  const s = p.trades.find((t) => t.symbol === "SPYx")!;
  assert.equal(s.kind, "xstock");
  assert.equal(s.sellTxUrl, "https://solscan.io/tx/sellTx");
  const b = p.trades.find((t) => t.symbol === "BONK")!;
  assert.equal(b.status, "open");
  assert.equal(b.pnlUsd, -1.5, "open: valued at the last sell quote");
  const j = p.trades.find((t) => t.symbol === "JUP")!;
  assert.equal(j.autonomous, false);
  assert.equal(j.reason, "manual (not chosen by Claude)");

  assert.deepEqual([p.autonomous.trades, p.autonomous.wins, p.autonomous.losses, p.autonomous.open], [3, 1, 1, 1]);
  assert.deepEqual([p.manual.trades, p.manual.losses], [1, 1]);
  assert.equal(p.totals.realizedUsd, Math.round((2.5 - 1.2 - 0.01) * 1e6) / 1e6);
  assert.equal(p.totals.unrealizedUsd, -1.5);
  assert.deepEqual(p.byChainKind.map((g) => `${g.chain}|${g.kind}|${g.trades}`), ["base|base_stock|1", "solana|xstock|1", "solana|trending|2"]);
  // Costs: the 5 live cycles since the start (4 buys + 1 none), Claude in 3 buys + 1 none.
  assert.equal(p.totals.cycles, 5);
  assert.equal(p.totals.decisions, 3 + 1);
  assert.equal(p.totals.dataUsd, 0.06);
  assert.ok(p.totals.claudeUsd > 0);
  assert.equal(p.totals.gasUsd, Math.round((4 * 0.01 + 3 * 0.02) * 1e6) / 1e6, "4 buys and the 3 sells since the start");
  const net = p.totals.realizedUsd + p.totals.unrealizedUsd - p.totals.dataUsd - p.totals.claudeUsd - p.totals.gasUsd;
  assert.ok(Math.abs(p.totals.netUsd - net) < 1e-5);
  assert.ok(Math.abs(p.totals.pnlPerTradeUsd! - (p.totals.realizedUsd + p.totals.unrealizedUsd) / 4) < 1e-5);
  assert.ok(Math.abs(p.totals.costPerDecisionUsd! - (p.totals.dataUsd + p.totals.claudeUsd) / 4) < 1e-5);
  // Nothing secret: no key-like field names in the JSON.
  assert.doesNotMatch(JSON.stringify(p), /api[_-]?key|secret|token_?value|bearer|rpc/i);
});

test("track record before its start: nothing counted, everything live is 'earlier'", () => {
  const p = buildPerformance({ selects: [sel({ id: "a", at: "2026-12-14T00:00:00.000Z", position: pos("a", { token: "0x1", symbol: "A", cost: 1 }) })], exits: [], positions: [], since: null });
  assert.equal(p.started, false);
  assert.equal(p.trades.length, 0);
  assert.equal(p.earlier.trades, 1);
});

test("the long-kept live record keeps what the track record reads, without Claude's raw output", () => {
  const r = sel({ id: "s1", at: SINCE, position: pos("s1", { token: "0x1", symbol: "A", cost: 5 }), reason: "why" });
  const c = perfSelect(r) as any;
  assert.equal(c.decision.reason, "why");
  assert.equal(c.decision.llm.output, null);
  assert.equal(c.decision.llm.usage.inputTokens, 6000);
  assert.equal(c.position.costUsd, 5);
  assert.equal(c.swap.circle.txHash, "0xbuy");
  assert.equal(c.trending, undefined);
});

test("track record: data per seller and trades per candidate source (tracked traders apart)", () => {
  const p1 = { ...pos("t1", { token: "Trk", symbol: "TRK", cost: 20, chain: "solana" }), source: "tracked", openedAt: "2026-12-16T05:00:00.000Z" };
  const s1 = { ...sel({ id: "t1", at: "2026-12-16T05:00:00.000Z", chain: "solana", position: p1 }), research: { considered: 1, bought: [], spentUsd: 0.2, pendingUsd: 0, skipped: [], bySellerUsd: { CoinGecko: 0.02, Nansen: 0.18 } } };
  s1.decision.usedNansen = true;
  const s2 = sel({ id: "old", at: "2026-12-16T02:00:00.000Z", data: 0.01 });
  const p = buildPerformance({ selects: [s1, s2], exits: [exit(p1, "2026-12-16T09:00:00.000Z", 21, "take_profit")], positions: [], since: SINCE });
  assert.deepEqual(p.totals.dataBySellerUsd, { CoinGecko: 0.03, Nansen: 0.18 }, "a cycle without the split counts as CoinGecko");
  assert.deepEqual(p.bySource.map((g) => [g.source, g.trades, g.wins]), [["tracked", 1, 1]]);
  assert.equal(p.trades[0].source, "tracked");
  assert.equal(p.trades[0].usedNansen, true);
});

test("track record: each trade's claims with the data cited (seller, value, tx), the decisions that bought nothing, the citation failures", () => {
  const p1 = { ...pos("c1", { token: "XsNVDA", symbol: "NVDAx", cost: 10, stock: true, chain: "solana" }), openedAt: "2026-12-23T15:00:00.000Z" };
  const s1 = sel({ id: "c1", at: "2026-12-23T15:00:00.000Z", chain: "solana", position: p1 });
  s1.decision.claims = [{ claim: "NVDA reported results (8-K item 2.02)", citations: [{ id: "edinet402.NVDAx.current_reports.0.items.0.item", value: "2.02" }] }];
  s1.decision.citations = [{ id: "edinet402.NVDAx.current_reports.0.items.0.item", cited: "2.02", stored: "2.02", seller: "EDINET402", endpoint: "/api/solana-stocks/NVDAx", tx: "5edinet", paid: "x402", usd: 0.005 }];
  s1.decision.citationCheck = { rule: "r", retried: true, result: "ok", attempts: [{ ok: false, failures: [{ kind: "uncited_number", claim: 0, detail: "x" }] }, { ok: true, failures: [] }] };
  const s2 = sel({ id: "c2", at: "2026-12-23T18:00:00.000Z", chain: "solana" });
  s2.decision.reason = "見送り（引用不一致）: claim 1 writes 9%";
  s2.decision.citationCheck = { rule: "r", retried: true, result: "rejected", attempts: [{ ok: false, failures: [{ kind: "value_mismatch", claim: 0, detail: "a" }] }, { ok: false, failures: [{ kind: "unknown_id", claim: 0, detail: "b" }] }] };
  const p = buildPerformance({ selects: [s1, s2], exits: [], positions: [{ ...p1, last: { valueUsd: 10.5 } }] as any[], since: SINCE });
  assert.equal(p.trades[0].evidence[0].tx, "5edinet");
  assert.equal(p.trades[0].claims[0].citations[0].value, "2.02");
  assert.deepEqual(p.declined.map((d) => [d.id, d.action]), [["c2", "見送り（引用不一致）"]]);
  assert.deepEqual(p.citationFailures, { decisions: 2, firstAttempt: 2, secondAttempt: 1, byKind: { uncited_number: 1, value_mismatch: 1, unknown_id: 1 } });
});
