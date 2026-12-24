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
  assert.deepEqual(numbersIn("the market closes at 13:00 ET today"), ["13:00"], "a clock time is one value");
  const b = new EvidenceBook();
  b.put("aa.limits.us_market", "US market open (closes 13:00 ET)", { seller: "AA", endpoint: "computed", tx: null, paid: "computed", usd: null });
  assert.deepEqual(checkCitations({ action: "none", claims: [{ claim: "the market closes at 13:00 ET", citations: [{ id: "aa.limits.us_market", value: "US market open (closes 13:00 ET)" }] }] }, b, { requireNonPrice: true }), []);
  assert.deepEqual(checkCitations({ action: "none", claims: [{ claim: "the market closes at 13:00 ET", citations: [] }] }, b, { requireNonPrice: true }).map((f) => f.detail), ["claim 1 cites nothing: \"the market closes at 13:00 ET\"", "claim 1 writes 13:00, which none of its citations hold"]);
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

test("pick: only the failed claim goes back, with the ids it may cite; the fix replaces that claim and the rest stay", async () => {
  const twoClaims = (q: string) => ({ action: "buy", token: "XsNVDA", amount_usd: 10, claims: [claimFrom(q, "the round trip loses 0.2%", "aa.roundtrip.NVDAx.loss_pct"), claimFrom(q, "NVDA reported results and should rise 9% this week", "edinet402.NVDAx.current_reports.0.form")] });
  const fix = (q: string) => ({ claims: [{ number: 2, ...claimFrom(q, "NVDA reported results in an 8-K, and the take profit is 5%", "edinet402.NVDAx.current_reports.0.form", "aa.limits.exit_rules_tokenized_stocks.take_profit_pct") }] });
  const c = claude([twoClaims, fix]);
  const d = await pick([stockCand()], limits, [], { client: c.client, ...llm }, null, undefined, "solana");
  assert.equal(c.prompts.length, 2);
  const retry = c.prompts[1];
  assert.match(retry, /### Claim 2: "NVDA reported results and should rise 9% this week"\nCited: edinet402\.NVDAx\.current_reports\.0\.form = 8-K\nFailed:\n- claim 2 writes 9%, which none of its citations hold\nIds you may cite for it:\n`edinet402\.NVDAx\.current_reports\.0\.form` = "8-K"/);
  assert.ok(retry.includes("`aa.limits.exit_rules_tokenized_stocks.take_profit_pct` = 5"), "the conditions are offered");
  assert.ok(!retry.includes("Claim 1") && !retry.includes("## Candidates") && !retry.includes("aa.roundtrip.NVDAx.usdc_back"), "not the whole input again, and not the claim that passed");
  assert.ok(retry.length < c.prompts[0].length, `the retry (${retry.length} chars) is shorter than the first input (${c.prompts[0].length})`);
  assert.equal(d.action, "buy");
  assert.deepEqual(d.claims!.map((x) => x.claim), ["the round trip loses 0.2%", "NVDA reported results in an 8-K, and the take profit is 5%"]);
  assert.deepEqual(d.citationCheck!.attempts.map((a) => a.ok), [false, true]);
  assert.equal(d.citationCheck!.result, "ok");
  assert.deepEqual(d.citationCheck!.retry, { claims: [2], ids: d.citationCheck!.retry!.ids, replaced: [2], dropped: [], added: 0 });
  assert.equal(d.llm!.usage!.inputTokens, 2000, "both calls are counted in Claude's cost");
});

test("pick: a retry may drop a claim it cannot fix, and a buy with no value that is not a price gets the token's Nansen / EDINET402 ids for one new claim", async () => {
  const priceOnly = (q: string) => ({ action: "buy", token: "XsNVDA", amount_usd: 10, claims: [claimFrom(q, "the round trip is cheap", "aa.roundtrip.NVDAx.loss_pct")] });
  const add = (q: string) => ({ claims: [{ number: 0, ...claimFrom(q, "NVDA filed an 8-K", "edinet402.NVDAx.current_reports.0.form") }] });
  const c = claude([priceOnly, add]);
  const d = await pick([stockCand()], limits, [], { client: c.client, ...llm }, null, undefined, "solana");
  assert.match(c.prompts[1], /### The answer as a whole \(add it as claim number 0\)\n- a buy must cite at least one value that is not a price/);
  assert.equal(d.action, "buy");
  assert.equal(d.citationCheck!.retry!.added, 1);
  const drop = (q: string) => ({ action: "none", token: "", amount_usd: 0, claims: [claimFrom(q, "the round trip is cheap", "aa.roundtrip.NVDAx.loss_pct"), claimFrom(q, "it could rise 9%", "aa.roundtrip.NVDAx.loss_pct")] });
  const n = await pick([stockCand()], limits, [], { client: claude([drop, () => ({ claims: [{ number: 2, claim: "", citations: [] }] })]).client, ...llm }, null, undefined, "solana");
  assert.equal(n.citationCheck!.result, "ok");
  assert.deepEqual(n.citationCheck!.retry!.dropped, [2]);
  assert.deepEqual(n.claims!.map((x) => x.claim), ["the round trip is cheap"]);
});

test("the prompt: only config/claude-fields.json's fields are sent; every value is kept and a cited hidden value still checks; XBRL: the latest quarter and the year before", async () => {
  const { shown, fieldOf, quartersShown, fieldsConfig } = await import("../trading/fields");
  const cfg = fieldsConfig()!;
  assert.ok(cfg && cfg.version);
  assert.deepEqual(fieldOf("coingecko.trending.REPPO.attributes.volume_usd.h24"), { kind: "coingecko.trending", owner: "REPPO", rest: ["attributes", "volume_usd", "h24"] });
  assert.equal(shown("coingecko.trending.REPPO.attributes.price_change_percentage.h24", cfg), true);
  assert.equal(shown("coingecko.trending.REPPO.attributes.base_token_price_native_currency", cfg), false);
  assert.equal(shown("coingecko.token_info.X.included.0.attributes.transactions.h1.buys", cfg), false, "the token info's pools are not sent");
  assert.equal(shown("nansen.who_bought_sold.X.data.3.address", cfg), false);
  assert.equal(shown("nansen.who_bought_sold.X.data.3.address_label", cfg), true);
  assert.equal(shown("nansen.flow_intelligence.X.data.0.whale_net_flow_usd", cfg), true);
  assert.equal(shown("nansen.flow_intelligence.X.data.0.whale_avg_flow_usd", cfg), false);
  assert.equal(shown("aa.roundtrip.X.route_buy", cfg), false);
  assert.equal(shown("aa.limits.exit_rules.max_hold_hours", cfg), true);
  assert.equal(shown("aa.positions", cfg), true);
  assert.equal(shown("edinet402.signals.NVDAx", cfg), true);
  const company = { financials: { operating_income: { quarterly: [{ end: "2026-10-25", value: 77520000000, accession: "a" }, { end: "2026-07-26", value: 1 }, { end: "2026-04-26", value: 2 }, { end: "2025-10-26", value: 36010000000 }, { end: "2025-07-27", value: 3 }] } } };
  assert.deepEqual([...quartersShown(company).get("operating_income")!], [0, 3]);
  assert.equal(shown("edinet402.NVDA.financials.operating_income.quarterly.0.value", cfg, company), true);
  assert.equal(shown("edinet402.NVDA.financials.operating_income.quarterly.3.value", cfg, company), true, "the same quarter a year before");
  assert.equal(shown("edinet402.NVDA.financials.operating_income.quarterly.1.value", cfg, company), false);
  assert.equal(shown("edinet402.NVDA.financials.operating_income.quarterly.0.accession", cfg, company), false);
  // In a pick: the hidden values are kept and checkable.
  const big = stockCand();
  big.edinet = { ...big.edinet!, body: JSON.stringify({ current_reports: [{ form: "8-K", accepted: "2026-12-21T16:05:00-05:00", accession: "0001-26-1", items: [{ item: "2.02" }] }], ...company }) };
  let sent = "";
  const hiddenCite = (q: string) => {
    sent = q;
    return { action: "none", token: "", amount_usd: 0, claims: [{ claim: "an older quarter's operating income was 1", citations: [{ id: "edinet402.NVDAx.financials.operating_income.quarterly.1.value", value: "1" }] }] };
  };
  const d = await pick([big], limits, [], { client: claude([hiddenCite]).client, ...llm }, null, undefined, "solana");
  assert.ok(sent.includes("`edinet402.NVDAx.financials.operating_income.quarterly.3.value` = 36010000000"));
  assert.ok(!sent.includes("quarterly.1.value") && !sent.includes("accession"), "hidden fields are not sent");
  assert.equal(d.citationCheck!.result, "ok", "a cited value Claude was not shown still checks against what was bought");
  assert.ok(d.prompt!.hidden > 0 && d.prompt!.shown > 0);
  assert.equal(d.prompt!.fields, cfg.version);
});

test("pick: two failed answers are not bought (見送り（引用不一致）), and there is no third call", async () => {
  const stillBad = (q: string) => ({ claims: [{ number: 1, ...claimFrom(q, "NVDA filed and should rise 9% this week", "edinet402.NVDAx.current_reports.0.form") }] });
  const c = claude([uncitedNumber, stillBad, good]);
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
