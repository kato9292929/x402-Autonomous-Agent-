/**
 * The public decision log (aa.x402jp.com/decisions, 2026-12-23): every live
 * cycle as it happens — what was considered and where it came from, how far
 * the cycle got (and, when it stopped before Claude, at which step and with
 * how many left), Claude's decision and amount, its claims with the data each
 * cites (the value, who sold it, the payment's tx), the citation check, the
 * trade's tx — and every sale and every Morpho deposit or withdrawal, in one
 * list. One page per JST day, a JSON Feed and an RSS feed of the latest.
 *
 * Built on request from the stored live records (perf_selects, perf_exits,
 * morpho_runs), so an entry is on its day's page as soon as it is recorded.
 * Public facts only: no keys, no wallet ids, no prompts.
 */
import type { SelectRunRecord, ExitRunRecord } from "./event-store";
import type { MorphoRun } from "../trading/morpho";

export const SITE = "https://aa.x402jp.com";
/** The data sellers' credits, for JSON answers and feeds. */
export const ATTRIBUTION = "Data by CoinGecko API (https://www.coingecko.com/en/api). Powered by Nansen API (https://www.nansen.ai/)";
const NANSEN_LINK = `<a href="https://www.nansen.ai/" target="_blank" rel="noopener">Powered by Nansen API</a>`;
type Chain = "base" | "solana";

export interface LogCite {
  id: string;
  value: string;
  seller: string | null;
  endpoint: string | null;
  tx: string | null;
  txUrl: string | null;
  paid: string | null;
}

export interface LogEntry {
  id: string;
  at: string;
  /** JST day (the page it is on). */
  day: string;
  kind: "select" | "exit" | "morpho";
  chain: Chain;
  title: string;
  /** select */
  candidates?: Array<{ symbol: string; token: string; source: string }>;
  stage?: { claude: boolean; text: string; counts: Record<string, number | null> };
  decision?: { action: string; symbol: string | null; usd: number; reason: string; refused: string | null };
  claims?: Array<{ claim: string; cites: LogCite[] }>;
  check?: { result: string; retried: boolean; failures: Array<{ kind: string; detail: string }> } | null;
  trade?: { side: "buy" | "sell"; usd: number | null; tx: string | null; txUrl: string | null; error: string | null } | null;
  /** exit */
  exit?: { symbol: string | null; reason: string; proceedsUsd: number | null; realizedUsd: number | null };
  /** morpho */
  morpho?: { action: string; amountUsd: number; ok: boolean; reason: string; vault: string; apy: number | null; interestUsd: number | null; txs: Array<{ description: string; hash: string | null; url: string | null }>; why: string | null };
  /** The Morpho moves a select made (before the buy, after the cycle). */
  morphoNote?: string | null;
  /** The candidate limit: who was given to Claude and who was left out, with the values they were ranked by. */
  ranking?: { max: number; rule: string; given: LogRankRow[]; cut: LogRankRow[]; held: LogRankRow[] } | null;
  /** Nansen answers left out before Claude: a USD figure above the token's market cap. */
  nansenDropped?: Array<{ symbol: string; kind: string; field: string; valueUsd: number; capUsd: number; times?: number }>;
  /** Claude this cycle: calls, tokens and cost. */
  claude?: { calls: number; inputTokens: number; outputTokens: number; costUsd: number | null } | null;
}

export interface LogRankRow {
  rank: number;
  symbol: string;
  source: string;
  turnover: number | null;
  volume24hUsd: number | null;
  liquidityUsd: number | null;
  lossPct: number | null;
  h24Pct: number | null;
  surged: boolean;
  why: string;
}

export const jstDayOf = (at: string) => new Date(Date.parse(at) + 9 * 3_600_000).toISOString().slice(0, 10);
const chainOf = (c: string | undefined): Chain => (c === "solana" ? "solana" : "base");
/** A tx's explorer link: 0x… on Base (the data and swaps paid there), anything else a Solana signature. */
export const txLink = (tx: string | null | undefined): string | null => (!tx ? null : /^0x[0-9a-fA-F]{64}$/.test(tx) ? `https://basescan.org/tx/${tx}` : /^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(tx) ? `https://solscan.io/tx/${tx}` : null);
const SOURCE: Record<string, string> = { trending: "トレンド", major: "主要銘柄", stocks: "株式トークン", tracked: "追跡トレーダー (Nansen)", netflow: "Smart Money 流入 (Nansen)", manual: "手動" };
const sourceLabel = (s: string | undefined, chain: Chain) => (s === "stocks" && chain === "solana" ? "xStocks" : SOURCE[s ?? ""] ?? s ?? "?");
const EXIT: Record<string, string> = { take_profit: "利確", profit_lock: "利益確保", stop_loss: "損切り", expiry: "保有期限", manual: "手動", transfer_fee: "送金手数料の検出", paused: "発行体の一時停止" };
const usd = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `$${n.toFixed(2)}`);

function fromSelect(r: SelectRunRecord): LogEntry {
  const chain = chainOf(r.chain);
  const d = r.decision as SelectRunRecord["decision"] & { claims?: Array<{ claim: string; citations: Array<{ id: string; value: string }> }>; citations?: Array<{ id: string; cited: string; seller: string | null; endpoint: string | null; tx: string | null; paid: string | null }>; citationCheck?: { retried: boolean; result: string; attempts: Array<{ failures: Array<{ kind: string; detail: string }> }> } };
  const ev = new Map((d.citations ?? []).map((c) => [`${c.id}\u0000${c.cited}`, c]));
  const claims = (d.claims ?? []).map((c) => ({
    claim: c.claim,
    cites: c.citations.map((x) => {
      const e = ev.get(`${x.id}\u0000${x.value}`) ?? (d.citations ?? []).find((y) => y.id === x.id) ?? null;
      return { id: x.id, value: x.value, seller: e?.seller ?? null, endpoint: e?.endpoint ?? null, tx: e?.tx ?? null, txUrl: txLink(e?.tx), paid: e?.paid ?? null };
    }),
  }));
  const f = (r as { funnel?: import("../trading/select").Funnel }).funnel ?? null;
  const rk = (r as { ranking?: import("../trading/rank").Ranking | null }).ranking ?? null;
  const rr = (x: import("../trading/rank").RankRow): LogRankRow => ({ rank: x.rank, symbol: x.symbol ?? x.token.slice(0, 8), source: sourceLabel(x.source === "xstocks" ? "stocks" : x.source === "nansen" ? "tracked" : x.source, x.source === "xstocks" ? "solana" : chain), turnover: x.turnover, volume24hUsd: x.volume24hUsd, liquidityUsd: x.liquidityUsd, lossPct: x.lossPct, h24Pct: x.h24Pct ?? null, surged: !!x.surged, why: x.why });
  const claude = !!d.llm || claims.length > 0;
  const lastNote = [...(r.notes ?? [])].reverse().find((n) => !/^CoinGecko purchases|^Morpho:|^trending tokens off/.test(n)) ?? "";
  const sw = r.swap;
  const swTx = (sw as { circle?: { txHash?: string } | null } | null)?.circle?.txHash ?? null;
  const m = (r as { morpho?: SelectRunRecord["morpho"] }).morpho ?? null;
  const mNote = m
    ? [m.beforeBuy ? `買う前に Morpho から ${usd(m.beforeBuy.amountUsd)} 引き出し${m.beforeBuy.ok ? "（確定）" : "（未確定のため買わず）"}` : null, m.after?.run ? `選定のあと Morpho に${m.after.run.action === "deposit" ? "預け入れ" : "から引き出し"} ${usd(m.after.run.amountUsd)}${m.after.run.ok ? "" : "（未完了）"}` : m.after ? `Morpho：動かさず（${m.after.plan.reason}）` : null].filter(Boolean).join(" / ")
    : null;
  const action = d.action === "buy" && r.position ? "買い" : d.action === "buy" ? "買いを送らず" : /見送り（引用不一致）/.test(d.reason ?? "") ? "見送り（引用不一致）" : claude ? "買わない" : "Claude を呼ぶ前に停止";
  return {
    id: r.id,
    at: r.at,
    day: jstDayOf(r.at),
    kind: "select",
    chain,
    title: `${chain === "base" ? "Base" : "Solana"} 選定：${action}${d.symbol ? ` ${d.symbol}` : ""}${r.position ? ` ${usd(r.position.costUsd)}` : d.sizeUsd ? ` ${usd(d.sizeUsd)}` : ""}`,
    candidates: (r.candidates ?? []).map((c) => ({ symbol: c.symbol ?? c.token.slice(0, 8), token: c.token, source: sourceLabel(c.source, chain) })),
    stage: {
      claude,
      text: claude ? "Claude が判断" : f?.stage ?? (lastNote || "Claude を呼ぶ前に停止"),
      counts: f
        ? { seen: f.seen ?? null, trending: f.trending, filters_passed: f.filtersPassed, majors_ranked: f.majorsRanked, stocks_seen: f.stocksSeen, stocks_passed: f.stocksPassed, nansen_added: f.nansenAdded, round_trips: f.roundTrips, round_trips_passed: f.roundTripsPassed, passed: f.passed ?? null, given: f.given ?? f.candidates }
        : { trending: r.trending ? r.trending.length : null, filters_passed: r.filters?.passed ?? null, round_trips: (r.sellability ?? []).length || null, candidates: (r.candidates ?? []).length },
    },
    decision: { action: d.action, symbol: d.symbol, usd: r.position?.costUsd ?? d.sizeUsd ?? 0, reason: d.reason ?? "", refused: r.plan?.refused ?? null },
    claims,
    check: d.citationCheck ? { result: d.citationCheck.result, retried: d.citationCheck.retried, failures: d.citationCheck.attempts.flatMap((a) => a.failures) } : null,
    trade: sw ? { side: "buy", usd: r.position?.costUsd ?? sw.usd ?? null, tx: swTx, txUrl: txLink(swTx), error: sw.error ?? null } : null,
    morphoNote: mNote,
    nansenDropped: (r.candidates ?? []).flatMap((c) => (c.nansenDropped ?? []).map((x) => ({ symbol: c.symbol ?? c.token.slice(0, 8), kind: x.key.replace(/^nansen_/, "").replace(/:.*$/, ""), field: x.field, valueUsd: x.valueUsd, capUsd: x.capUsd, ...(x.times ? { times: x.times } : {}) }))),
    ranking: rk ? { max: rk.max, rule: rk.rule, given: rk.given.map(rr), cut: rk.cut.map(rr), held: rk.held.map(rr) } : null,
    claude: (r as { claude?: LogEntry["claude"] }).claude ?? null,
  };
}

function fromExit(x: ExitRunRecord): LogEntry {
  const chain = chainOf(x.chain);
  const tx = (x.swap as { circle?: { txHash?: string } | null } | null)?.circle?.txHash ?? null;
  return {
    id: x.id,
    at: x.at,
    day: jstDayOf(x.at),
    kind: "exit",
    chain,
    title: `${chain === "base" ? "Base" : "Solana"} 売却：${x.symbol ?? x.token.slice(0, 8)}（${EXIT[x.reason] ?? x.reason}）${x.realizedUsd !== null ? ` 損益 ${x.realizedUsd >= 0 ? "+" : "−"}$${Math.abs(x.realizedUsd).toFixed(2)}` : ""}`,
    exit: { symbol: x.symbol, reason: EXIT[x.reason] ?? x.reason, proceedsUsd: x.proceedsUsd, realizedUsd: x.realizedUsd },
    trade: { side: "sell", usd: x.proceedsUsd, tx, txUrl: txLink(tx), error: x.swap?.error ?? null },
  };
}

function fromMorpho(m: MorphoRun): LogEntry {
  return {
    id: m.id,
    at: m.at,
    day: jstDayOf(m.at),
    kind: "morpho",
    chain: "base",
    title: `Morpho ${m.action === "deposit" ? "預け入れ" : "引き出し"} ${usd(m.amountUsd)}${m.ok ? "" : "（送らず／未完了）"}`,
    morpho: {
      action: m.action,
      amountUsd: m.movedUsd ?? m.amountUsd,
      ok: m.ok,
      reason: m.reason,
      vault: m.vault.name || m.vault.address,
      apy: m.apy,
      interestUsd: m.interestUsd,
      txs: m.txs.map((t) => ({ description: t.description, hash: t.hash, url: txLink(t.hash) })),
      why: m.ok ? null : m.check.reason ?? m.error,
    },
  };
}

/** Every live record as a log entry, newest first. */
export function buildLog(input: { selects: SelectRunRecord[]; exits: ExitRunRecord[]; morpho: MorphoRun[] }): LogEntry[] {
  const out: LogEntry[] = [];
  for (const r of input.selects) if (!r.dryRun) out.push(fromSelect(r));
  for (const x of input.exits) if (!x.dryRun && (x.swap || x.realizedUsd !== null)) out.push(fromExit(x));
  for (const m of input.morpho) out.push(fromMorpho(m));
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/* ── rendering ───────────────────────────────────────────────────────────── */

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (tx: string) => (tx.length > 20 ? `${tx.slice(0, 10)}…${tx.slice(-6)}` : tx);
const link = (url: string | null, text: string) => (url ? `<a href="${esc(url)}" rel="noopener">${esc(text)}</a>` : esc(text));
const time = (at: string) => { const x = new Date(Date.parse(at) + 9 * 3_600_000).toISOString(); return `${x.slice(0, 10)} ${x.slice(11, 16)} JST`; };
const COUNT_LABEL: Record<string, string> = { seen: "見た銘柄", trending: "トレンド一覧", filters_passed: "トレンドの絞り込み通過", majors_ranked: "主要銘柄", stocks_seen: "株式トークン", stocks_passed: "株式の基準通過", nansen_added: "Nansen 由来", round_trips: "往復見積り", round_trips_passed: "往復見積り通過", passed: "絞り込み後の候補", given: "Claude に渡した候補", candidates: "候補" };
const pct = (n: number | null) => (n === null ? "—" : `${n}%`);
const big = (n: number | null): string => (n === null ? "—" : n < 0 ? `−${big(-n)}` : n >= 1e12 ? `$${(n / 1e12).toFixed(2)}T` : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);
const rankLi = (x: LogRankRow) => `<li>${x.rank ? `${x.rank}. ` : ""}<b>${esc(x.symbol)}</b> <small>${esc(x.source)}</small> 出来高÷流動性 ${esc(x.turnover ?? "—")}（${esc(big(x.volume24hUsd))} ÷ ${esc(big(x.liquidityUsd))}）· 往復 ${esc(pct(x.lossPct))}${x.h24Pct !== null ? ` · 24時間 ${x.h24Pct >= 0 ? "+" : ""}${esc(x.h24Pct)}%` : ""}${x.surged ? ` <small>24時間で+${esc(x.h24Pct)}%のため後ろに回した</small>` : ""}${x.why ? ` <small>${esc(/^best of its source/.test(x.why) ? "出どころの最上位" : /^by rank/.test(x.why) ? "順位で" : /over the limit/.test(x.why) ? "上限で外れた" : x.why === "already held" ? "保有中" : x.why.replace(/^same as held /, "保有中と同じ: "))}</small>` : ""}</li>`;

function entryHtml(e: LogEntry): string {
  const parts: string[] = [`<article class="e e--${e.kind}" id="${esc(e.id)}"><header><time datetime="${esc(e.at)}">${esc(time(e.at))}</time><h2>${esc(e.title)}</h2></header>`];
  if (e.kind === "select") {
    if (e.ranking) {
      parts.push(`<p class="cands"><b>Claude に渡した候補</b>（上限 ${esc(e.ranking.max)}）</p><ol class="rank">${e.ranking.given.map(rankLi).join("")}</ol>`);
      if (e.ranking.cut.length) parts.push(`<details class="cut"><summary>上限で外れた候補 ${e.ranking.cut.length}</summary><ol class="rank">${e.ranking.cut.map(rankLi).join("")}</ol></details>`);
      if (e.ranking.held.length) parts.push(`<p class="counts">保有中と同じで外した：${e.ranking.held.map((x) => esc(`${x.symbol}（${x.why.replace(/^same as held /, "")}）`)).join("、")}</p>`);
    } else if (e.candidates?.length) parts.push(`<p class="cands"><b>候補</b> ${e.candidates.map((c) => `<span class="c">${esc(c.symbol)}<small>${esc(c.source)}</small></span>`).join(" ")}</p>`);
    if (e.nansenDropped?.length) parts.push(`<p class="counts">Nansen の値が時価総額に対して大きすぎるため Claude に渡さず：${e.nansenDropped.map((x) => esc(`${x.symbol}（${x.kind} の ${x.field} ${big(x.valueUsd)} ＞ 時価総額 ${big(x.capUsd)}${x.times ? ` の${x.times}倍` : ""}）`)).join("、")}</p>`);
    const counts = Object.entries(e.stage?.counts ?? {}).filter(([, v]) => v !== null && v !== undefined);
    if (!e.stage?.claude) parts.push(`<p class="stop"><b>止まった段</b> ${esc(e.stage?.text ?? "")}</p>`);
    if (counts.length) parts.push(`<p class="counts">${counts.map(([k, v]) => `${esc(COUNT_LABEL[k] ?? k)} ${esc(v)}`).join(" · ")}</p>`);
    if (e.claims?.length) {
      parts.push(`<ol class="claims">${e.claims
        .map((c) => `<li><p>${esc(c.claim)}</p><ul>${c.cites.map((x) => `<li><code>${esc(x.id)}</code> = <b>${esc(x.value)}</b> <span class="src">${x.paid === "computed" ? "AA の計算（見積り・上限）" : `${esc(x.seller ?? "")}${x.tx ? ` · 決済 ${link(x.txUrl, short(x.tx))}` : x.paid === "free" ? " · 無料" : ""}`}</span></li>`).join("")}</ul></li>`)
        .join("")}</ol>`);
      // Beside the wallets' trades and flows it quotes.
      if (e.claims.some((c) => c.cites.some((x) => x.id.startsWith("nansen.")))) parts.push(`<p class="counts">${NANSEN_LINK}</p>`);
    } else if (e.decision?.reason && e.stage?.claude) parts.push(`<p>${esc(e.decision.reason)}</p>`);
    if (e.claude) parts.push(`<p class="counts">Claude：${esc(e.claude.calls)} 回・入力 ${esc(e.claude.inputTokens.toLocaleString("en-US"))} トークン・出力 ${esc(e.claude.outputTokens.toLocaleString("en-US"))} トークン・${esc(e.claude.costUsd === null ? "—" : `$${e.claude.costUsd.toFixed(3)}`)}</p>`);
    if (e.check) parts.push(`<p class="check"><b>引用の照合</b> ${e.check.result === "ok" ? "一致" : "不一致（買わず）"}${e.check.retried ? "・出し直しあり" : ""}${e.check.failures.length ? `：${e.check.failures.map((f) => esc(`${f.kind} ${f.detail}`)).join(" / ")}` : ""}</p>`);
    if (e.decision?.refused) parts.push(`<p class="stop"><b>送らなかった理由</b> ${esc(e.decision.refused)}</p>`);
  }
  if (e.kind === "exit" && e.exit) parts.push(`<p>受け取り ${esc(usd(e.exit.proceedsUsd))} · 実現損益 ${esc(e.exit.realizedUsd === null ? "—" : `${e.exit.realizedUsd >= 0 ? "+" : "−"}$${Math.abs(e.exit.realizedUsd).toFixed(2)}`)}</p>`);
  if (e.trade) parts.push(`<p class="tx"><b>${e.trade.side === "buy" ? "買い" : "売り"}の tx</b> ${e.trade.tx ? link(e.trade.txUrl, short(e.trade.tx)) : esc(e.trade.error ?? "なし")}</p>`);
  if (e.morphoNote) parts.push(`<p class="mo">${esc(e.morphoNote)}</p>`);
  if (e.morpho) {
    const m = e.morpho;
    parts.push(`<p>${esc(m.vault)} · ${esc(m.reason)}${m.apy !== null ? ` · APY ${(m.apy * 100).toFixed(2)}%` : ""}${m.interestUsd !== null ? ` · 利息（累計）$${m.interestUsd.toFixed(4)}` : ""}</p>`);
    if (m.why) parts.push(`<p class="stop"><b>送らなかった理由</b> ${esc(m.why)}</p>`);
    if (m.txs.length) parts.push(`<p class="tx">${m.txs.map((t) => `${/^approve/i.test(t.description) ? "承認" : /^deposit/i.test(t.description) ? "預け入れ" : /^withdraw/i.test(t.description) ? "引き出し" : "tx"} ${t.hash ? link(t.url, short(t.hash)) : "未送信"}`).join(" · ")}</p>`);
  }
  parts.push("</article>");
  return parts.join("");
}

const STYLE = `:root{--bg:#fbfaf7;--fg:#1d1b16;--mut:#6b665a;--line:#e5e1d6;--card:#fff;--acc:#2f6f4f;--warn:#9a4b16}
@media (prefers-color-scheme:dark){:root{--bg:#15140f;--fg:#ece8dc;--mut:#a39d8e;--line:#2e2c24;--card:#1c1b15;--acc:#7cc59c;--warn:#e59a62}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}a{color:var(--acc)}
.sub{color:var(--mut);margin:0 0 20px}.days{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 20px;padding:0;list-style:none}.days a{display:inline-block;padding:2px 8px;border:1px solid var(--line);border-radius:6px;text-decoration:none}
.e{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin:0 0 12px;overflow-wrap:anywhere}.e header{display:flex;gap:10px;align-items:baseline}.e h2{font-size:16px;margin:0}.e time{color:var(--mut);font-size:13px;white-space:nowrap}
.e p{margin:6px 0}.cands .c{display:inline-block;margin:0 6px 4px 0;padding:1px 6px;border:1px solid var(--line);border-radius:5px}.cands small{color:var(--mut);margin-left:4px}
.counts,.src,.tx,.mo{color:var(--mut);font-size:13px}.stop b,.check b{color:var(--warn)}.claims{margin:6px 0;padding-left:20px}.claims ul{margin:2px 0 8px;padding-left:16px;font-size:13px}
.rank{margin:4px 0 6px;padding-left:22px;font-size:13px}.rank small{color:var(--mut);margin-left:4px}.cut summary{cursor:pointer;color:var(--mut);font-size:13px}
code{font-size:12px;background:color-mix(in srgb,var(--line) 50%,transparent);padding:0 3px;border-radius:3px}.e--morpho{border-left:3px solid var(--acc)}.e--exit{border-left:3px solid var(--warn)}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><link rel="alternate" type="application/feed+json" title="AA 判断の記録" href="/decisions/feed.json"><link rel="alternate" type="application/rss+xml" title="AA 判断の記録" href="/decisions/feed.xml"><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

const INTRO = `<p class="sub">AA（x402 Autonomous Agent）の本番の判断を、出たそばから載せています。Claude は、その回に x402 で買ったデータ（CoinGecko・Nansen・EDINET402）を引用して判断し、コードが引用を照合します。売却と、待機中の USDC の Morpho への預け入れ・引き出しも同じ一覧です。<a href="/decisions/feed.json">JSON Feed</a> · <a href="/decisions/feed.xml">RSS</a> · <a href="/">aa.x402jp.com</a><br>${NANSEN_LINK} · <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a></p>`;

export function dayPage(day: string, entries: LogEntry[], days: string[]): string {
  const list = entries.filter((e) => e.day === day);
  const nav = `<ul class="days">${days.slice(0, 30).map((d) => `<li><a href="/decisions/${d}"${d === day ? ' aria-current="page"' : ""}>${d}</a></li>`).join("")}</ul>`;
  return page(`AA 判断の記録 ${day}`, `<h1>判断の記録 ${esc(day)}（JST）</h1>${INTRO}${nav}${list.length ? list.map(entryHtml).join("") : "<p>この日の記録はまだありません。</p>"}`);
}

export function indexPage(entries: LogEntry[]): string {
  const days = daysOf(entries);
  return dayPage(days[0] ?? jstDayOf(new Date().toISOString()), entries, days);
}

export const daysOf = (entries: LogEntry[]) => [...new Set(entries.map((e) => e.day))].sort().reverse();

const summary = (e: LogEntry) =>
  e.kind === "select"
    ? [e.candidates?.length ? `候補 ${e.candidates.map((c) => `${c.symbol}（${c.source}）`).join("、")}` : null, e.nansenDropped?.length ? `Nansen の値が時価総額に対して大きすぎて渡さず ${e.nansenDropped.map((x) => `${x.symbol}（${x.kind} ${big(x.valueUsd)} ＞ ${big(x.capUsd)}${x.times ? `×${x.times}` : ""}）`).join("、")}` : null, e.ranking?.cut.length ? `上限で外れた候補 ${e.ranking.cut.map((x) => `${x.rank}. ${x.symbol}`).join("、")}` : null, e.claude ? `Claude 入力 ${e.claude.inputTokens} / 出力 ${e.claude.outputTokens} トークン・$${e.claude.costUsd?.toFixed(3) ?? "—"}` : null, e.stage?.claude ? null : `止まった段：${e.stage?.text}`, ...(e.claims ?? []).map((c) => `・${c.claim}`), e.check ? `引用の照合：${e.check.result === "ok" ? "一致" : "不一致"}${e.check.retried ? "（出し直しあり）" : ""}` : null, e.trade?.tx ? `買いの tx ${e.trade.tx}` : null, e.morphoNote]
        .filter(Boolean)
        .join("\n")
    : e.kind === "exit"
      ? `${e.exit?.reason} · 受け取り ${usd(e.exit?.proceedsUsd)} · 実現損益 ${e.exit?.realizedUsd ?? "—"}${e.trade?.tx ? ` · tx ${e.trade.tx}` : ""}`
      : `${e.morpho?.vault} · ${e.morpho?.reason}${e.morpho?.txs.length ? ` · tx ${e.morpho.txs.map((t) => t.hash).filter(Boolean).join(", ")}` : ""}`;

/** JSON Feed 1.1 of the latest entries. */
export function jsonFeed(entries: LogEntry[], n = 50): unknown {
  return {
    version: "https://jsonfeed.org/version/1.1",
    title: "AA 判断の記録",
    home_page_url: `${SITE}/decisions`,
    feed_url: `${SITE}/decisions/feed.json`,
    description: "AA（x402 Autonomous Agent）の本番の判断・売却・Morpho の預け入れと引き出し。判断ごとに、Claude の主張と引用したデータ（値・売り手・決済 tx）、照合の結果。" + ` ${ATTRIBUTION}`,
    language: "ja",
    items: entries.slice(0, n).map((e) => ({
      id: `${SITE}/decisions/${e.day}#${e.id}`,
      url: `${SITE}/decisions/${e.day}#${encodeURIComponent(e.id)}`,
      title: e.title,
      content_text: summary(e),
      date_published: e.at,
      tags: [e.kind, e.chain],
      _aa: e,
    })),
  };
}

/** RSS 2.0 of the latest entries. */
export function rssFeed(entries: LogEntry[], n = 50): string {
  const x = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  const items = entries
    .slice(0, n)
    .map((e) => `<item><title>${x(e.title)}</title><link>${SITE}/decisions/${e.day}#${encodeURIComponent(e.id)}</link><guid isPermaLink="false">${x(e.id)}</guid><pubDate>${new Date(e.at).toUTCString()}</pubDate><description>${x(summary(e))}</description></item>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>AA 判断の記録</title><link>${SITE}/decisions</link><description>AA（x402 Autonomous Agent）の本番の判断・売却・Morpho の預け入れと引き出し。${ATTRIBUTION}</description><language>ja</language>${items}</channel></rss>`;
}
