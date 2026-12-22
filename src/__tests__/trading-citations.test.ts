/** Citations (2026-12-23): Claude's reasons must cite the data the cycle bought; the code checks them, one retry, then not bought. */
process.env.TRADING_NANSEN = "false";
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCitations, numbersIn, parseNumber, valueMatches, EvidenceBook, type EvidenceSource } from "../trading/evidence";
import { pick, type Candidate } from "../trading/pick";
import { asCandidatePool } from "../trading/stocks";
import { claimFrom } from "./cite-helper";

const src: EvidenceSource = { seller: "EDINET402", endpoint: "/api/solana-stocks/NVDA", tx: "5tx", paid: "x402", usd: 0.005 };
const book = () => {
  const b = new EvidenceBook();
  b.add("coingecko.token_price.NVDAx", { h24_price_change_percentage: "-7.1386", h24_volume_usd: "3912345.5", token_prices: "180.4" }, { ...src, seller: "CoinGecko" });
  b.add("edinet402.NVDA", { current_reports: [{ form: "8-K", accepted: "2026-12-21T16:05:00-05:00", items: [{ item: "2.02" }] }] }, src);
  b.put("edinet402.MSFT.filings", "none: No tender offer, Schedule 13D/13G or 8-K filing for this company. Not charged.", { ...src, tx: null, paid: "free" });
  b.add("aa.limits", { exit_rules_tokenized_stocks: { max_hold_us_trading_days: 5, take_profit_pct: 5 } }, { seller: "AA", endpoint: "computed", tx: null, paid: "computed", usd: null });
  return b;
};

test("numbers in a claim: prices, changes, volumes and dates count; 8-K, 13D, h24, 24h, 2x do not", () => {
  assert.deepEqual(numbersIn("NVDAx is down 7.1% over h24 with $3.9M of 24h volume; an 8-K (item 2.02) on 2026-12-21; 13D filers; a 2x move"), ["2026-12-21", "7.1%", "$3.9M", "2.02"]);
  assert.deepEqual(numbersIn("−3% stop within 5 trading days"), ["−3%", "5"]);
});

test("values: equal within the rounding written, K/M/B and %, sign ignored; text equal or a prefix", () => {
  assert.equal(valueMatches("-7.1%", "-7.1386"), true);
  assert.equal(valueMatches("7.14", "-7.1386"), true, "the sign is in the words (down 7.14%)");
  assert.equal(valueMatches("7.2", "-7.1386"), false);
  assert.equal(valueMatches("$3.9M", "3912345.5"), true);
  assert.equal(valueMatches("3.8M", "3912345.5"), false);
  assert.equal(valueMatches("180", "180.4"), true);
  assert.equal(valueMatches("181", "180.4"), false);
  assert.equal(valueMatches("2026-12-21", "2026-12-21T16:05:00-05:00"), true);
  assert.equal(valueMatches("8-K", "8-K"), true);
  assert.equal(valueMatches("10-Q", "8-K"), false);
  assert.deepEqual(parseNumber("1,250.5"), { n: 1250.5, half: 0.05 });
});

test("the check: an uncited number, an unknown id, a wrong value, and a buy without a non-price citation are each refused", () => {
  const b = book();
  const ok = { action: "none", claims: [{ claim: "NVDAx is down 7.1% in 24h", citations: [{ id: "coingecko.token_price.NVDAx.h24_price_change_percentage", value: "-7.14" }] }] };
  assert.deepEqual(checkCitations(ok, b, { requireNonPrice: true }), []);
  const uncited = checkCitations({ action: "none", claims: [{ claim: "NVDAx is down 7.1% on $3.9M of volume", citations: [{ id: "coingecko.token_price.NVDAx.h24_price_change_percentage", value: "-7.14" }] }] }, b, { requireNonPrice: true });
  assert.deepEqual(uncited.map((f) => f.kind), ["uncited_number"]);
  assert.match(uncited[0].detail, /\$3\.9M/);
  const unknown = checkCitations({ action: "none", claims: [{ claim: "volume is rising", citations: [{ id: "coingecko.token_price.NVDAx.h1_volume", value: "1" }] }] }, b, { requireNonPrice: true });
  assert.deepEqual(unknown.map((f) => f.kind), ["unknown_id"]);
  const wrong = checkCitations({ action: "none", claims: [{ claim: "NVDAx trades at 190", citations: [{ id: "coingecko.token_price.NVDAx.token_prices", value: "190" }] }] }, b, { requireNonPrice: true });
  assert.deepEqual(wrong.map((f) => f.kind), ["value_mismatch"]);
  const none = checkCitations({ action: "none", claims: [{ claim: "no edge", citations: [] }] }, b, { requireNonPrice: true });
  assert.deepEqual(none.map((f) => f.kind), ["no_citation"]);
  const priceOnly = checkCitations({ action: "buy", claims: ok.claims }, b, { requireNonPrice: true });
  assert.deepEqual(priceOnly.map((f) => f.kind), ["no_non_price_citation"]);
  const withFiling = { action: "buy", claims: [...ok.claims, { claim: "NVDA reported results (8-K, item 2.02) on 2026-12-21", citations: [{ id: "edinet402.NVDA.current_reports.0.items.0.item", value: "2.02" }, { id: "edinet402.NVDA.current_reports.0.accepted", value: "2026-12-21" }] }] };
  assert.deepEqual(checkCitations(withFiling, b, { requireNonPrice: true }), []);
  const noFilings = { action: "buy", claims: [...ok.claims, { claim: "MSFT has no filings in the way", citations: [{ id: "edinet402.MSFT.filings", value: "none" }] }] };
  assert.deepEqual(checkCitations(noFilings, b, { requireNonPrice: true }), [], "that a company has no filings counts");
  const limit = { action: "none", claims: [{ claim: "+5% within 5 trading days is not supported", citations: [{ id: "aa.limits.exit_rules_tokenized_stocks.take_profit_pct", value: "5" }, { id: "aa.limits.exit_rules_tokenized_stocks.max_hold_us_trading_days", value: "5" }] }] };
  assert.deepEqual(checkCitations(limit, b, { requireNonPrice: true }), []);
});

/** A tokenized stock with EDINET402's answer. */
const stockCand = (): Candidate => ({
  pool: asCandidatePool({ address: "XsNVDA", symbol: "NVDAx", priceUsd: 180.4, marketCapUsd: null, volume24hUsd: 3912345.5, change24hPct: -7.1386, reserveUsd: 900000 }, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", null, "xStocks"),
  sell: { token: "XsNVDA", symbol: "NVDAx", ok: true, venue: "jupiter", testUsd: 19, tokenOut: "1", usdcBack: 18.96, lossPct: 0.2, routing: { buy: "x", sell: "x" }, route: { buy: "r", sell: "r" }, transferFeeBps: null, reason: "ok", tried: [] },
  info: null,
  source: "stocks",
  edinet: { key: "edinet_sec:NVDAx", ticker: "NVDAx", status: "filings", body: JSON.stringify({ current_reports: [{ form: "8-K", accepted: "2026-12-21T16:05:00-05:00", items: [{ item: "2.02" }] }] }), tx: "5edinetTx", at: "2026-12-22T15:00:00Z", signals: [] },
});
const limits = { buyMaxUsd: 50, heldMaxUsd: 100, heldCostUsd: 0, maxTokens: 4, heldCount: 0, usdcAvailable: 19, maxBuyNowUsd: 19, takeProfitPct: 20, stopLossPct: 10, maxHoldH: 48, stock: { takeProfitPct: 5, stopLossPct: 3, maxHoldTradingDays: 5 } };

/** Claude stand-in: answers in turn, each built from the prompt it gets. */
function claude(answers: Array<(prompt: string) => unknown>) {
  const prompts: string[] = [];
  const client = { beta: { messages: { parse: async (p: any) => { prompts.push(p.messages[0].content); const a = answers[Math.min(prompts.length - 1, answers.length - 1)](p.messages[0].content); return { model: p.model, stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 100 }, content: [], parsed_output: a }; } } } } as any;
  return { client, prompts };
}
const llm = { model: "claude-opus-5-5", effort: "medium" as const };
const good = (q: string) => ({ action: "buy", token: "XsNVDA", amount_usd: 10, claims: [claimFrom(q, "NVDA reported results, an 8-K with item 2.02", "edinet402.NVDAx.current_reports.0.form", "edinet402.NVDAx.current_reports.0.items.0.item"), claimFrom(q, "the round trip loses 0.2%", "aa.roundtrip.NVDAx.loss_pct")] });
const uncitedNumber = (q: string) => ({ action: "buy", token: "XsNVDA", amount_usd: 10, claims: [claimFrom(q, "NVDA reported results and should rise 9% this week", "edinet402.NVDAx.current_reports.0.form")] });

test("pick: a failed answer is sent back once with what failed; the second, correct answer is bought", async () => {
  const c = claude([uncitedNumber, good]);
  const d = await pick([stockCand()], limits, [], { client: c.client, ...llm }, null, undefined, "solana");
  assert.equal(c.prompts.length, 2);
  assert.match(c.prompts[1], /## Your previous answer was rejected by the citation check\n- claim 1 writes 9%, which none of its citations hold/);
  assert.equal(d.action, "buy");
  assert.equal(d.citationCheck!.retried, true);
  assert.deepEqual(d.citationCheck!.attempts.map((a) => a.ok), [false, true]);
  assert.equal(d.citationCheck!.result, "ok");
  const filing = d.citations!.find((x) => x.id === "edinet402.NVDAx.current_reports.0.items.0.item")!;
  assert.deepEqual([filing.seller, filing.endpoint, filing.tx, filing.stored], ["EDINET402", "/api/solana-stocks/NVDAx", "5edinetTx", "2.02"]);
  assert.equal(d.llm!.usage!.inputTokens, 2000, "both calls are counted in Claude's cost");
});

test("pick: two failed answers are not bought (見送り（引用不一致）), and there is no third call", async () => {
  const c = claude([uncitedNumber, uncitedNumber, good]);
  const d = await pick([stockCand()], limits, [], { client: c.client, ...llm }, null, undefined, "solana");
  assert.equal(c.prompts.length, 2);
  assert.equal(d.action, "none");
  assert.match(d.reason, /^見送り（引用不一致）/);
  assert.equal(d.citationCheck!.result, "rejected");
  assert.deepEqual(d.citationCheck!.attempts.map((a) => a.failures.map((f) => f.kind)), [["uncited_number"], ["uncited_number"]]);
});

test("pick: a buy citing only prices is sent back; a none citing only prices is fine", async () => {
  const priceOnly = (q: string) => ({ action: "buy", token: "XsNVDA", amount_usd: 10, claims: [claimFrom(q, "the round trip is cheap", "aa.roundtrip.NVDAx.loss_pct")] });
  const c = claude([priceOnly, priceOnly]);
  const d = await pick([stockCand()], limits, [], { client: c.client, ...llm }, null, undefined, "solana");
  assert.equal(d.action, "none");
  assert.deepEqual(d.citationCheck!.attempts[0].failures.map((f) => f.kind), ["no_non_price_citation"]);
  const noneAnswer = (q: string) => ({ action: "none", token: "", amount_usd: 0, claims: [claimFrom(q, "the round trip is cheap but that is no reason", "aa.roundtrip.NVDAx.loss_pct")] });
  const n = await pick([stockCand()], limits, [], { client: claude([noneAnswer]).client, ...llm }, null, undefined, "solana");
  assert.equal(n.citationCheck!.result, "ok");
  assert.equal(n.citationCheck!.retried, false);
});
