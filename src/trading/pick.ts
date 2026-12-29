/**
 * V2: Claude picks 0 or 1 token to buy from the candidates that survived the
 * code filters and the sellability check.
 *
 * Claude gets every value the cycle bought (CoinGecko, Nansen, EDINET402) and
 * AA's own quotes and limits as "`id` = value" lines (evidence.ts: the id says
 * the seller, endpoint, token and field, as sent). It returns schema-checked
 * JSON: buy or none, the token, the amount, and its reasons as claims, each
 * with the ids and values it rests on. The code checks the citations; a
 * failed answer is sent back once, a second failure is not bought.
 *
 * No call is made when there is no candidate or the trending list did not
 * pass Seller Probe's checks. A token outside the candidates, or an amount
 * over a cap, is not bought (the agent records the proposal and why).
 */
import * as z from "zod/v4";
import type { Bought } from "./research";
import type { TrendingPool, Sellability } from "./trending";
import { askClaude, type LlmCall, type LlmOptions } from "./decide";
import { checkCitations, resolveCitations, numbersIn, valueMatches, EvidenceBook, TOLERANCE_RULE, type CitationFailure, type Claim, type EvidenceSource } from "./evidence";
import { edinetTicker } from "./edinet";
import { fieldsConfig, shown } from "./fields";

export type CandidateSource = "trending" | "major" | "stocks" | "tracked" | "netflow" | "manual";

export interface Candidate {
  pool: TrendingPool;
  sell: Sellability;
  /** Token info bought for it (trending and smart-money candidates; null for stocks). */
  info: Bought | null;
  /** Where it came from: the trending list, the major tokens, the tokenized stocks, the tracked traders' buys, Smart Money netflow, or a manual request. */
  source?: CandidateSource;
  /** The paid call that put it forward (the trending list; the major tokens' token_price), so its values carry that payment. */
  listed?: Bought | null;
  /** A major token's place by CoinGecko's market cap among the major tokens this cycle (1 = largest). */
  majorRank?: number;
  /** Nansen answers bought for it (who-bought-sold, flow-intelligence), unedited. */
  nansen?: Array<{ key: string; bought: Bought }>;
  /** Why Nansen put it forward: the tracked traders' buys (with their 30/90-day record), or its netflow row. */
  smartMoney?: { trackedBuys?: unknown; netflow?: unknown } | null;
  /** EDINET402: the SEC filings of the US company behind a tokenized stock, and the off-hours signals naming its token. */
  edinet?: { key: string; ticker: string; status: "filings" | "none"; body: string | null; tx: string | null; at: string; signals: Array<{ date: string; signal: unknown }> } | null;
}

export const PickSchema = z.object({
  action: z.enum(["buy", "none"]).describe("buy = swap USDC for the chosen token; none = buy nothing this cycle"),
  token: z.string().describe("The chosen token's address (one of the candidates); empty string for none"),
  amount_usd: z.number().describe("USDC to spend; 0 for none"),
  claims: z
    .array(
      z.object({
        claim: z.string().describe("One reason, in a sentence. Every number or date written here must be one of this claim's cited values"),
        citations: z.array(z.object({ id: z.string().describe("An id exactly as given in the data"), value: z.string().describe("Its value as given") })).describe("The data this claim rests on"),
      })
    )
    .describe("The reasons for the decision, buy or none, each with the data it rests on"),
});

export interface CitationCheck {
  rule: string;
  attempts: Array<{ ok: boolean; failures: CitationFailure[] }>;
  retried: boolean;
  result: "ok" | "rejected";
  /** The retry: the claims sent back and the ids offered for them (not the whole input again). */
  retry?: { claims: number[]; ids: number; replaced: number[]; dropped: number[]; added: number } | null;
}

/** The retry's answer: only the claims that failed, rewritten (an empty claim drops it); number 0 adds one. */
export const RetrySchema = z.object({
  claims: z
    .array(
      z.object({
        number: z.number().describe("The number of the claim rewritten (as given); 0 adds a new claim"),
        claim: z.string().describe("The claim rewritten; empty string drops it. Every number or date written here must be one of its cited values"),
        citations: z.array(z.object({ id: z.string().describe("An id exactly as offered"), value: z.string().describe("Its value as offered") })),
      })
    )
    .describe("The rewritten claims only"),
});

export const RETRY_SYSTEM_PROMPT = [
  "You fix claims that failed a citation check. A claim cites the data it rests on: the id exactly as offered and its value as offered.",
  "Every number or date written in a claim must be one of that claim's cited values. Write time windows as the field names (h1, h6, h24, m15), not as numbers of hours or minutes. A condition (a cap, take profit, stop loss, holding time) is either cited from aa.limits or not written.",
  "Rewrite only the claims you are given, citing only the ids offered for them; drop a claim (empty text) when it cannot be made to cite its numbers. The decision itself (buy or none, the token, the amount) does not change.",
].join("\n");

export interface PickDecision {
  action: "buy" | "none";
  token: string | null;
  symbol: string | null;
  sizeUsd: number;
  reason: string;
  usedData: string[];
  unusedData: Array<{ key: string; why: string }>;
  llm: LlmCall | null;
  /** Claude's reasons, each with the ids and values it cited. */
  claims?: Claim[];
  /** The cited values with the stored value, the seller, the endpoint and the payment (tx) behind each. */
  citations?: ReturnType<typeof resolveCitations>;
  citationCheck?: CitationCheck;
  /** What Claude was sent: the field config, the lines sent and the values kept but not sent. */
  prompt?: { fields: string; shown: number; hidden: number };
}

export interface PickLimits {
  buyMaxUsd: number;
  heldMaxUsd: number;
  heldCostUsd: number;
  maxTokens: number;
  heldCount: number;
  /** USDC the wallet may use: the balance less the reserve. */
  usdcAvailable: number | null;
  /** The most this buy may be: the per-buy cap, the room under the total, the USDC available; the round trips were quoted at it. */
  maxBuyNowUsd?: number | null;
  /** Which positions the total and the token count cover (e.g. "Base and Solana together"). */
  heldScope?: string;
  takeProfitPct: number;
  stopLossPct: number;
  /** Profit lock: the gain that sets it and the gain it is then sold at. */
  lock?: { triggerPct: number; floorPct: number };
  maxHoldH: number;
  /** Exit rules for tokenized stocks, and the US market now. */
  stock?: { takeProfitPct: number; stopLossPct: number; maxHoldTradingDays: number };
  usMarket?: string;
}

/** The chain the pick is for: its name, its quote tokens and what its tokenized stocks are. */
export interface PickChain {
  label: string;
  quotes: string;
  stocks: string;
}
export const BASE_PICK: PickChain = { label: "Base", quotes: "USDC or WETH", stocks: "tokenized US stocks on Base (Coinbase Tokenized Stock, base.org/stocks)" };
export const SOLANA_PICK: PickChain = { label: "Solana", quotes: "USDC or SOL", stocks: "tokenized US stocks on Solana (Backed's xStocks, SPL Token-2022; the issuer can pause and move them)" };

export const pickSystemPrompt = (c: PickChain) => [
  `You pick at most one token for an autonomous agent on ${c.label} to buy with USDC. Candidates come from: tokens trending on CoinGecko in the last hour; major tokens on ${c.label}, ranked by CoinGecko's market cap; ${c.stocks}; and tokens Nansen points to.`,
  `Trending, major and Nansen candidates have passed code filters (liquidity, 24h volume, pool age, not a stablecoin, no community suspicious reports, quote token ${c.quotes}); stock candidates have passed the liquidity and 24h volume floors. All have a round-trip quote at the amount that could be bought showing they can be sold back.`,
  "You get every value the cycle bought for the candidates — CoinGecko's market data, Nansen's flows, EDINET402's SEC filings — and AA's own round-trip quotes, limits and open positions, as lines of `id` = value. Each id says where the value came from (seller, endpoint, token, field as sent). A tokenized stock follows its share price; the US market may be closed.",
  "The code sells every position by fixed rules you do not control: take profit, stop loss, a profit lock (once the gain has reached its trigger, the position is sold if it falls back to its floor), or the maximum holding time (given in the limits; tokenized stocks have their own, tighter rules and no profit lock). Choose a token whose move over that horizon the data supports.",
  "Tokenized stocks are offered only while the US market is open.",
  "Some candidates come from Nansen: tokens bought since the last cycle by tracked traders (wallets in the top of Nansen's spot Smart Money PnL leaderboard for both 30 and 90 days; you get who bought, when, how much, and each wallet's 30- and 90-day realized PnL, win rate and trades), and tokens with a large 24h Smart Money inflow. They passed the same filters and round trip. A tracked trader's buy is information, not an order to copy: the fill comes later than theirs.",
  "Ids starting with nansen. are Nansen's answers, edinet402. EDINET402's, coingecko. CoinGecko's, aa. AA's own quotes and limits.",
  "For a tokenized stock you also get, under edinet402.<ticker>, the SEC filings of the US company behind it from EDINET402 (tender offers, Schedule 13D/13G holders, 8-K items with their acceptance time, XBRL financials), or that it has none; and under edinet402.signals.<symbol> the filings published while the US market was closed since the last trading day that meet EDINET402's rules (new 13D, 13D/A up 2+ points, tender offers, 8-K key items), or that there are none.",
  "Choosing nothing is a normal outcome. Choose none when the data does not support a buy.",
  "The amount is in USD and must not exceed max_buy_now_usd (the per-buy cap, the room left under the total held, and the USDC available, whichever is least). Choose the amount yourself within it; anything over a cap is not bought. The round trips were quoted at max_buy_now_usd; a smaller amount is quoted again before it is sent. Use 0 for none.",
  "Give your reasons as claims, buy or none. Each claim cites the data it rests on: the id exactly as given and its value as given. Every number or date you write in a claim (a price, a change, a volume, a filing date, a limit such as 5 trading days) must be one of that claim's cited values; leave out numbers you cannot cite. Cite only ids given here.",
  "A buy must cite at least one value that is not a price: Nansen's (nansen.…) or EDINET402's (edinet402.…; that a company has no filings counts).",
  "Conditions are numbers too: a cap, the take profit, the stop loss, a holding time in hours or US trading days. Cite them from aa.limits (its ids are given) or do not write them. Write time windows as the field names (h1, h6, h24, m15), not as numbers of hours or minutes.",
  "The code checks every citation. An answer that cites an id it was not given, a value that differs from the one given, or a number it does not cite is sent back once; a second such answer is not bought.",
].join("\n");
export const PICK_SYSTEM_PROMPT = pickSystemPrompt(BASE_PICK);

const sym = (c: { pool: { base: { symbol: string | null; address: string } } }) => c.pool.base.symbol ?? c.pool.base.address;
const idSym = (c: { pool: { base: { symbol: string | null; address: string } } }) => sym(c).replace(/[\s.`=]+/g, "_");
export const dataKey = {
  trending: (c: Candidate) => `trending:${sym(c)}`,
  pool: (c: Candidate) => `pool:${sym(c)}`,
  sell: (c: Candidate) => `roundtrip:${sym(c)}`,
  info: (c: Candidate) => `token_info:${sym(c)}`,
  nansen: (kind: string, c: { pool: { base: { symbol: string | null; address: string } } }) => `nansen_${kind}:${sym(c)}`,
  tracked: (c: Candidate) => `nansen_tracked_buys:${sym(c)}`,
  netflow: (c: Candidate) => `nansen_netflow:${sym(c)}`,
  edinet: (c: { pool: { base: { symbol: string | null; address: string } } }) => `edinet_sec:${sym(c)}`,
  edinetSignals: (c: { pool: { base: { symbol: string | null; address: string } } }) => `edinet_signals:${sym(c)}`,
};

/** Whether Claude rested its decision on EDINET402's SEC filings (a cited edinet402. id, or an older edinet_ key). */
export const usedEdinet = (used: string[]) => used.some((k) => k.startsWith("edinet_") || k.startsWith("edinet402."));
/** Whether Claude rested its decision on Nansen's data (a cited nansen. id, or an older nansen_ key). */
export const usedNansen = (used: string[]) => used.some((k) => k.startsWith("nansen_") || k.startsWith("nansen."));

const computed: EvidenceSource = { seller: "AA", endpoint: "computed (quotes, limits)", tx: null, paid: "computed", usd: null };
const from = (seller: string, b: Bought): EvidenceSource => ({
  seller,
  endpoint: (() => {
    try {
      return new URL(b.record.request.url).pathname;
    } catch {
      return b.record.request.url;
    }
  })(),
  tx: b.record.tx,
  paid: b.record.tx ? "x402" : "free",
  usd: b.record.amount_usd ?? b.record.quoted_usd,
});
const parse = (body: string | null): unknown => {
  try {
    return body ? JSON.parse(body) : null;
  } catch {
    return body;
  }
};

function edinetParts(c: Candidate, book: EvidenceBook, chainId: "base" | "solana"): string[] {
  const e = c.edinet;
  if (!e) return [];
  const ticker = (edinetTicker(c.pool.base.symbol, chainId) ?? e.ticker).replace(/[\s.`=]+/g, "_");
  const src: EvidenceSource = { seller: "EDINET402", endpoint: `/api/solana-stocks/${e.ticker}`, tx: e.tx, paid: e.tx ? "x402" : "free", usd: e.tx ? 0.005 : 0 };
  const out: string[] = [];
  if (e.status === "none") {
    const msg = (parse(e.body) as { message?: string; error?: string } | null) ?? null;
    out.push(`#### ${e.key}: EDINET402 (SEC filings of the US company, ticker ${e.ticker}): none (404, not charged)`, book.put(`edinet402.${ticker}.filings`, `none: ${msg?.message ?? msg?.error ?? "no filings found"}`, src));
  } else {
    out.push(`#### ${e.key}: GET https://osd.x402jp.com/api/solana-stocks/${e.ticker}?view=full (EDINET402: SEC filings of the US company, ticker ${e.ticker}; bought ${e.at.slice(0, 16)}Z${e.tx ? `, tx ${e.tx}` : ""})`, ...book.add(`edinet402.${ticker}`, parse(e.body), src));
  }
  out.push(`#### ${dataKey.edinetSignals(c)}: off-hours SEC signals naming its token, since the last trading day (EDINET402)`);
  const sigSrc: EvidenceSource = { seller: "EDINET402", endpoint: "/api/solana-stocks/signals", tx: null, paid: "free", usd: null };
  if (e.signals.length) out.push(...book.add(`edinet402.signals.${idSym(c)}`, e.signals, sigSrc));
  else out.push(book.put(`edinet402.signals.${idSym(c)}`, "none", sigSrc));
  return out;
}

function nansenParts(c: Candidate, book: EvidenceBook): string[] {
  const out: string[] = [];
  const smSrc: EvidenceSource = { seller: "Nansen", endpoint: "/api/v1/smart-money", tx: null, paid: "x402", usd: null };
  if (c.smartMoney?.trackedBuys) out.push(`#### ${dataKey.tracked(c)}: tracked traders' buys since the last cycle (Nansen smart-money/dex-trades; wallet records from the 30- and 90-day spot PnL leaderboard)`, ...book.add(`nansen.tracked_buys.${idSym(c)}`, c.smartMoney.trackedBuys, smSrc));
  if (c.smartMoney?.netflow) out.push(`#### ${dataKey.netflow(c)}: its row in Nansen smart-money/netflow`, ...book.add(`nansen.netflow.${idSym(c)}`, c.smartMoney.netflow, smSrc));
  for (const n of c.nansen ?? []) {
    const kind = n.key.replace(/^nansen_/, "").replace(/:.*$/, "");
    out.push(`#### ${n.key}: POST ${n.bought.record.request.url} ${JSON.stringify(n.bought.record.request.body)} (Nansen, paid ${n.bought.record.amount_usd ?? n.bought.record.quoted_usd ?? "?"} USDC${n.bought.record.tx ? `, tx ${n.bought.record.tx}` : ""})`, ...book.add(`nansen.${kind}.${idSym(c)}`, n.bought.body ? parse(n.bought.body) : n.bought.json, from("Nansen", n.bought)));
  }
  return out;
}

/** CoinGecko's token_price answer, per stock symbol: `coingecko.token_price.<symbol>.<field>`. */
function stockLines(stocks: Bought, cands: Candidate[], book: EvidenceBook): string[] {
  const a = ((stocks.json as { data?: { attributes?: Record<string, Record<string, unknown>> } } | null)?.data?.attributes ?? {}) as Record<string, Record<string, unknown>>;
  const src = from("CoinGecko", stocks);
  const out: string[] = [];
  for (const c of cands) {
    const addr = c.pool.base.address.toLowerCase();
    for (const [field, byAddr] of Object.entries(a)) {
      if (!byAddr || typeof byAddr !== "object") continue;
      const hit = Object.entries(byAddr).find(([k]) => k.toLowerCase() === addr);
      if (hit) out.push(book.put(`coingecko.token_price.${idSym(c)}.${field}`, hit[1], src));
    }
  }
  return out;
}

const roundTrip = (c: Candidate, book: EvidenceBook) => [
  `#### ${dataKey.sell(c)}: quotes on ${c.sell.venue}, buy $${c.sell.testUsd} then sell what it buys (AA's quotes, not bought)`,
  ...book.add(`aa.roundtrip.${idSym(c)}`, { test_usd: c.sell.testUsd, usdc_back: c.sell.usdcBack, loss_pct: c.sell.lossPct, route_buy: c.sell.route.buy, route_sell: c.sell.route.sell }, computed),
];

export function buildPickPrompt(
  cands: Candidate[],
  limits: PickLimits,
  positions: Array<{ chain?: string; token: string; symbol: string | null; costUsd: number; valueUsd: number | null; openedAt: string }>,
  stocks: Bought | null = null,
  book: EvidenceBook = new EvidenceBook(),
  chainId: "base" | "solana" = "base"
): string {
  const parts: string[] = [];
  parts.push(
    "## Limits",
    ...book.add(
      "aa.limits",
      {
        per_buy_cap_usd: limits.buyMaxUsd,
        held_total_cap_usd: limits.heldMaxUsd,
        held_total_cost_usd: Number(limits.heldCostUsd.toFixed(2)),
        room_left_usd: Number(Math.max(0, limits.heldMaxUsd - limits.heldCostUsd).toFixed(2)),
        ...(limits.heldScope ? { held_total_covers: limits.heldScope } : {}),
        max_tokens: limits.maxTokens,
        tokens_held: limits.heldCount,
        usdc_available: limits.usdcAvailable === null ? "unknown" : Number(limits.usdcAvailable.toFixed(2)),
        ...(limits.maxBuyNowUsd != null ? { max_buy_now_usd: Number(limits.maxBuyNowUsd.toFixed(2)) } : {}),
        exit_rules: { take_profit_pct: limits.takeProfitPct, stop_loss_pct: -limits.stopLossPct, ...(limits.lock ? { profit_lock_trigger_pct: limits.lock.triggerPct, profit_lock_floor_pct: limits.lock.floorPct } : {}), max_hold_hours: limits.maxHoldH },
        ...(limits.stock
          ? { exit_rules_tokenized_stocks: { take_profit_pct: limits.stock.takeProfitPct, stop_loss_pct: -limits.stock.stopLossPct, max_hold_us_trading_days: limits.stock.maxHoldTradingDays, while_us_market_closed: "stop loss only" } }
          : {}),
        ...(limits.usMarket ? { us_market: limits.usMarket } : {}),
      },
      computed
    ),
    "## Open positions",
    ...(positions.length ? book.add("aa.positions", positions.map((p) => ({ ...p, symbol: p.symbol ?? p.token })), computed) : [book.put("aa.positions", "none", computed)]),
    "## Candidates"
  );
  const stockCands = cands.filter((c) => c.source === "stocks");
  if (stockCands.length) {
    if (stocks) parts.push(`### stocks: ${stocks.record.request.method} ${stocks.record.request.url}`, `CoinGecko onchain token prices for the tokenized stocks (one call); paid ${stocks.record.amount_usd ?? stocks.record.quoted_usd ?? "?"} USDC${stocks.record.tx ? `, tx ${stocks.record.tx}` : ""}`, ...stockLines(stocks, stockCands, book));
    for (const c of stockCands) parts.push(`### ${c.pool.base.symbol} — tokenized stock ${c.pool.base.address}`, ...roundTrip(c, book), ...nansenParts(c, book), ...edinetParts(c, book, chainId));
  }
  for (const c of cands.filter((x) => x.source !== "stocks")) {
    const net = c.pool.network ?? "base";
    const origin =
      c.source === "tracked" ? "bought by tracked traders (Nansen)" : c.source === "netflow" ? "Smart Money inflow (Nansen)" : c.source === "manual" ? "manual request" : c.source === "major" ? `major token, CoinGecko market cap rank ${c.majorRank ?? "?"} of the major tokens` : `trending rank ${c.pool.rank}`;
    const fromInfo = c.source === "tracked" || c.source === "netflow" || c.source === "major";
    parts.push(`### ${c.pool.base.symbol ?? "?"} — token ${c.pool.base.address} (${origin}, pool ${c.pool.address})`);
    if (c.source === "major" && c.listed)
      parts.push(`#### major_prices: ${c.listed.record.request.method} ${c.listed.record.request.url} (CoinGecko onchain token prices of the major tokens, one call; paid ${c.listed.record.amount_usd ?? c.listed.record.quoted_usd ?? "?"} USDC${c.listed.record.tx ? `, tx ${c.listed.record.tx}` : ""})`, ...stockLines(c.listed, [c], book));
    parts.push(
      fromInfo ? `#### ${dataKey.pool(c)}: its most liquid pool, from the token info below (CoinGecko, x402)` : `#### ${dataKey.trending(c)}: its entry in GET /onchain/networks/${net}/trending_pools?duration=1h (CoinGecko, x402${c.listed?.record.tx ? `, tx ${c.listed.record.tx}` : ""})`,
      ...book.add(
        `coingecko.${fromInfo ? "pool" : "trending"}.${idSym(c)}`,
        c.pool.raw,
        fromInfo && c.info ? { ...from("CoinGecko", c.info) } : c.listed ? { ...from("CoinGecko", c.listed), endpoint: `/onchain/networks/${net}/trending_pools` } : { seller: "CoinGecko", endpoint: `/onchain/networks/${net}/trending_pools`, tx: null, paid: "x402", usd: null }
      ),
      ...roundTrip(c, book)
    );
    if (c.info) parts.push(`#### ${dataKey.info(c)}: ${c.info.record.request.method} ${c.info.record.request.url} (CoinGecko, paid ${c.info.record.amount_usd ?? c.info.record.quoted_usd ?? "?"} USDC${c.info.record.tx ? `, tx ${c.info.record.tx}` : ""})`, ...book.add(`coingecko.token_info.${idSym(c)}`, c.info.body ? parse(c.info.body) : c.info.json, from("CoinGecko", c.info)));
    parts.push(...nansenParts(c, book), ...edinetParts(c, book, chainId));
  }
  return parts.filter((x) => x !== "").join("\n");
}

/**
 * The retry's message: each failed claim (1-based number) with its failures and
 * the ids it may cite — the ones it cited, the values in the book that equal a
 * number it wrote, the ids that look like one it got wrong, and aa.limits. An
 * answer-level failure (no claims, a buy with no value that is not a price)
 * offers the chosen token's Nansen and EDINET402 values for one new claim.
 */
export function retryRequest(d: z.infer<typeof PickSchema>, failures: CitationFailure[], book: EvidenceBook, cands: Candidate[]): { text: string; claims: number[]; ids: number } {
  const all = [...book.items.values()];
  const line = (id: string) => {
    const it = book.get(id);
    return it ? `\`${id}\` = ${typeof it.value === "string" ? JSON.stringify(it.value) : String(it.value)}` : null;
  };
  const limits = all.filter((x) => x.id.startsWith("aa.limits.")).map((x) => x.id);
  const parts: string[] = [`Your decision: ${d.action}${d.action === "buy" ? ` ${d.token} $${d.amount_usd}` : ""}. These claims failed the citation check; rewrite only them.`];
  const byClaim = new Map<number, CitationFailure[]>();
  for (const f of failures) byClaim.set(f.claim, [...(byClaim.get(f.claim) ?? []), f]);
  let ids = 0;
  const sent: number[] = [];
  for (const [i, fs] of [...byClaim].sort((a, b) => a[0] - b[0])) {
    if (i < 0) continue;
    const c = d.claims[i];
    if (!c) continue;
    const offer = new Set<string>();
    for (const x of c.citations) if (book.get(x.id)) offer.add(x.id);
    for (const n of numbersIn(c.claim)) {
      if (c.citations.some((x) => valueMatches(n, x.value))) continue;
      for (const it of all) {
        if (offer.size > 40) break;
        if (it.value !== null && valueMatches(n, it.value)) offer.add(it.id);
      }
    }
    for (const x of c.citations) {
      if (book.get(x.id)) continue;
      const tail = x.id.split(".").slice(-1)[0];
      const owner = x.id.split(".")[2];
      for (const it of all) if (it.id.endsWith(`.${tail}`) && (!owner || it.id.includes(`.${owner}.`)) && offer.size < 40) offer.add(it.id);
    }
    for (const id of limits) offer.add(id);
    parts.push("", `### Claim ${i + 1}: ${JSON.stringify(c.claim)}`, `Cited: ${c.citations.map((x) => `${x.id} = ${x.value}`).join("; ") || "nothing"}`, "Failed:", ...fs.map((f) => `- ${f.detail}`), "Ids you may cite for it:", ...[...offer].map(line).filter((x): x is string => !!x));
    ids += offer.size;
    sent.push(i + 1);
  }
  const answerLevel = failures.filter((f) => f.claim < 0);
  if (answerLevel.length) {
    const tok = d.token.trim();
    const c = cands.find((x) => x.pool.base.address === tok || x.pool.base.address.toLowerCase() === tok.toLowerCase());
    const sym = c?.pool.base.symbol ?? null;
    const ticker = c ? edinetTicker(sym, /^0x/i.test(c.pool.base.address) ? "base" : "solana") : null;
    const offer = all.filter((x) => (sym && /^(nansen)\./.test(x.id) && x.id.includes(`.${sym}.`)) || (ticker && x.id.startsWith(`edinet402.${ticker}.`)) || (sym && x.id.startsWith(`edinet402.signals.${sym}`))).slice(0, 60);
    parts.push("", "### The answer as a whole (add it as claim number 0)", ...answerLevel.map((f) => `- ${f.detail}`), "Ids you may cite for it:", ...offer.map((x) => line(x.id)).filter((x): x is string => !!x));
    ids += offer.length;
    sent.push(0);
  }
  return { text: parts.join("\n"), claims: sent, ids };
}

/** The first answer with the failed claims replaced (or dropped) and any new one added. */
export function mergeRetry(d: z.infer<typeof PickSchema>, fixes: z.infer<typeof RetrySchema>["claims"], sent: number[]) {
  const claims: Array<Claim | null> = d.claims.map((c) => ({ ...c }));
  const replaced: number[] = [];
  const dropped: number[] = [];
  let added = 0;
  for (const f of fixes) {
    const n = Math.round(f.number);
    if (n === 0 && sent.includes(0) && f.claim.trim()) {
      claims.push({ claim: f.claim, citations: f.citations });
      added++;
    } else if (n >= 1 && n <= d.claims.length && sent.includes(n)) {
      if (!f.claim.trim()) {
        claims[n - 1] = null;
        dropped.push(n);
      } else {
        claims[n - 1] = { claim: f.claim, citations: f.citations };
        replaced.push(n);
      }
    }
  }
  return { answer: { ...d, claims: claims.filter((c): c is Claim => !!c) }, replaced, dropped, added };
}

const mergeCalls = (a: LlmCall, b: LlmCall): LlmCall => ({
  ...b,
  usage: a.usage || b.usage ? { inputTokens: (a.usage?.inputTokens ?? 0) + (b.usage?.inputTokens ?? 0), outputTokens: (a.usage?.outputTokens ?? 0) + (b.usage?.outputTokens ?? 0) } : null,
});

/** Claude's pick, with the code's guards and the citation check (one retry). */
export async function pick(
  cands: Candidate[],
  limits: PickLimits,
  positions: Parameters<typeof buildPickPrompt>[2],
  o: Pick<LlmOptions, "client" | "model" | "effort"> & { requireNonPrice?: boolean },
  stocks: Bought | null = null,
  chain: PickChain = BASE_PICK,
  chainId: "base" | "solana" = chain === SOLANA_PICK ? "solana" : "base"
): Promise<PickDecision> {
  const none = (reason: string, llm: LlmCall | null = null): PickDecision => ({ action: "none", token: null, symbol: null, sizeUsd: 0, reason, usedData: [], unusedData: [], llm });
  if (!cands.length) return none("no candidate passed the filters and the sellability check");
  // Every value bought is kept and checkable; only config/claude-fields.json's fields are sent.
  const fields = fieldsConfig();
  const book = new EvidenceBook((id, root) => shown(id, fields, root));
  const user = buildPickPrompt(cands, limits, positions, stocks, book, chainId);
  const system = pickSystemPrompt(chain);
  const requireNonPrice = o.requireNonPrice !== false;
  const first = await askClaude(o, system, user, PickSchema);
  if (first.failure || !first.parsed) return none(first.failure ?? "no answer", first.call);
  let d = first.parsed;
  let call = first.call;
  const check: CitationCheck = { rule: TOLERANCE_RULE, attempts: [], retried: false, result: "ok" };
  let failures = checkCitations(d, book, { requireNonPrice });
  check.attempts.push({ ok: !failures.length, failures });
  if (failures.length) {
    check.retried = true;
    // Only the failed claims go back, each with the ids it may cite; the decision and the other claims stay.
    const r = retryRequest(d, failures, book, cands);
    check.retry = { claims: r.claims, ids: r.ids, replaced: [], dropped: [], added: 0 };
    const second = await askClaude(o, RETRY_SYSTEM_PROMPT, r.text, RetrySchema);
    call = mergeCalls(first.call, second.call);
    if (second.failure || !second.parsed) {
      check.attempts.push({ ok: false, failures: [{ kind: "no_citation", claim: -1, detail: `second answer: ${second.failure ?? "none"}` }] });
      check.result = "rejected";
      return { ...none(`見送り（引用不一致）: ${failures.map((f) => f.detail).join("; ").slice(0, 300)}`, call), claims: d.claims, citations: resolveCitations(d.claims, book), citationCheck: check };
    }
    const merged = mergeRetry(d, second.parsed.claims, r.claims);
    check.retry = { ...check.retry, replaced: merged.replaced, dropped: merged.dropped, added: merged.added };
    d = merged.answer;
    failures = checkCitations(d, book, { requireNonPrice });
    check.attempts.push({ ok: !failures.length, failures });
    if (failures.length) {
      check.result = "rejected";
      return { ...none(`見送り（引用不一致）: ${failures.map((f) => f.detail).join("; ").slice(0, 300)}`, call), claims: d.claims, citations: resolveCitations(d.claims, book), citationCheck: check };
    }
  }
  const reason = d.claims.map((c) => c.claim).join(" ");
  const ids = [...new Set(d.claims.flatMap((c) => c.citations.map((x) => x.id)))];
  const base = { reason, usedData: ids, unusedData: [] as Array<{ key: string; why: string }>, llm: call, claims: d.claims, citations: resolveCitations(d.claims, book), citationCheck: check, prompt: { fields: fields?.version ?? "all", shown: book.counts.shown, hidden: book.counts.hidden } };
  if (d.action === "none") return { action: "none", token: null, symbol: null, sizeUsd: 0, ...base };
  const want = d.token.trim();
  const c = cands.find((x) => x.pool.base.address === want) ?? cands.find((x) => x.pool.base.address.toLowerCase() === want.toLowerCase() && /^0x/i.test(want));
  if (!c) return { ...base, action: "none", token: null, symbol: null, sizeUsd: 0, reason: `Claude chose ${d.token}, which is not a candidate: not bought. Its reason: ${reason}` };
  if (!(d.amount_usd > 0)) return { ...base, action: "none", token: null, symbol: null, sizeUsd: 0, reason: `Claude chose ${c.pool.base.symbol} with amount ${d.amount_usd}` };
  return { action: "buy", token: c.pool.base.address, symbol: c.pool.base.symbol, sizeUsd: Math.round(d.amount_usd * 100) / 100, ...base };
}
