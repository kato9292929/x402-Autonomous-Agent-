/** Tokenized stocks only (2026-12-22): no trending tokens, no data while the US market is closed, EDINET402's SEC filings for each stock candidate. */
process.env.TRADING_NANSEN = "false";
process.env.TRADING_TRENDING = "false"; // these tests cover the stocks-only setting (2026-12-22 to 23)
process.env.TRADING_MAJORS = "false";
import { test } from "node:test";
import assert from "node:assert/strict";
import { settings } from "../trading/config";
import { selectCycle, setSelectDepsForTest } from "../trading/select";
import { setTradingDepsForTest } from "../trading/agent";
import { edinetTicker, signalDates, signalsFor } from "../trading/edinet";
import { preflight, rebuildRequest, PREFLIGHT_RETRY } from "../spbuy/buy";
import { edinetTarget } from "../trading/edinet";
import { SOLANA_MAINNET } from "../probe/svm-client";
import type { ChainOps } from "../trading/chains";
import * as state from "../trading/state";
import { claimFrom } from "./cite-helper";

PREFLIGHT_RETRY.waitMs = 0;
const AAPL = "0xb200000000000000000000c2e324d24d7eecd1fb";
const MSFT = "0xb200000000000000000000ab99cfa739e253872b";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

test("trending and major tokens are on unless switched off (since 2026-12-23)", () => {
  assert.equal(settings({}).trending, true);
  assert.equal(settings({}).majors, true);
  assert.equal(settings({ TRADING_TRENDING: "false" }).trending, false);
  assert.equal(settings({ TRADING_MAJORS: "false" }).majors, false);
  assert.equal(settings({}).filters.maxRoundTripLossPct, 1.5);
});

test("EDINET402 tickers: Base's Coinbase tokens drop the trailing c, xStocks keep their symbol", () => {
  assert.equal(edinetTicker("MSFTc", "base"), "MSFT");
  assert.equal(edinetTicker("ANTc", "base"), "ANT");
  assert.equal(edinetTicker("VVV", "base"), null, "not a stock token");
  assert.equal(edinetTicker("SPYx", "solana"), "SPYx");
});

test("signals dates: from the last trading day through today (New York)", () => {
  // Monday 2026-12-21 15:00 UTC (10:00 ET): Friday, Saturday, Sunday, Monday.
  assert.deepEqual(signalDates(Date.parse("2026-12-21T15:00:00Z")), ["2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"]);
  // Tuesday: Monday and Tuesday.
  assert.deepEqual(signalDates(Date.parse("2026-12-22T15:00:00Z")), ["2026-12-21", "2026-12-22"]);
  // After Christmas (a holiday): back to the 24th.
  assert.deepEqual(signalDates(Date.parse("2026-12-28T15:00:00Z")), ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"]);
  const json = { signals: [{ form: "8-K", solana_tokens: [{ symbol: "AAPLx" }], reasons: ["8-K item 2.02"] }, { form: "SC 13D", solana_tokens: [{ symbol: "COSTx" }] }] };
  assert.equal(signalsFor(json, "AAPL").length, 1, "Base's AAPLc finds AAPLx's signal");
  assert.equal(signalsFor(json, "AAPLx").length, 1);
  assert.equal(signalsFor(json, "MSFT").length, 0);
});

test("our own seller's payee is paid only because EDINET402 is on the allowlist as our own", async () => {
  const doc = { x402Version: 2, error: "Payment required", resource: { url: "https://osd.x402jp.com/api/solana-stocks/MSFT", description: "x", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: SOLANA_MAINNET, amount: "5000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf", maxTimeoutSeconds: 300, extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } }] };
  const f = (async () => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") } })) as unknown as typeof fetch;
  const t = edinetTarget("company", "MSFT")!;
  assert.equal(t.network, SOLANA_MAINNET);
  const ok = await preflight(rebuildRequest(t), t, f);
  assert.equal(ok.ok, true);
  const plain = { ...t, allowOwnPayTo: undefined };
  const no = await preflight(rebuildRequest(plain), plain, f);
  assert.equal(no.ok, false, "anyone else's target is still refused for our own payee");
});

/** A Base-like chain with two tokenized stocks and no swaps (the cycle stops after Claude's pick). */
function stub(o: { calls: string[] }): ChainOps {
  const base: any = {
    id: "base",
    network: "base",
    label: "Base",
    usdc: USDC,
    quotes: new Set([USDC.toLowerCase()]),
    norm: (a: string) => a.toLowerCase(),
    prefix: "trading",
    explorerTx: (tx: string) => tx,
    reserveUsdc: 10,
    reserveNative: null,
    wallet: () => ({ id: "w", address: "0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8" }),
    usdcBalance: async () => 100,
    nativeBalance: async () => null,
    tokenBalance: async () => null,
    x402Client: () => ({}),
    dataTarget: (t: any) => t,
    sellability: async (t: any, usd: number) => ({ token: t.address, symbol: t.symbol, ok: true, venue: "uniswap", testUsd: usd, tokenOut: "1", usdcBack: usd * 0.998, lossPct: 0.2, routing: { buy: "x", sell: "x" }, route: { buy: "v3", sell: "v3" }, transferFeeBps: null, reason: "ok", tried: [] }),
    quoteBack: async () => ({ valueUsd: null, venue: null, error: null }),
    swap: async () => "swaps not configured in this test",
    gasUsd: async () => 0,
    isStock: (t: any) => [AAPL, MSFT].includes(String(t.address).toLowerCase()),
    stocksAllowed: true,
    stocks: async () => ({ tokens: [{ address: AAPL, symbol: "AAPLc" }, { address: MSFT, symbol: "MSFTc" }], note: null }),
    venues: ["uniswap"],
  };
  o.calls.push("chain");
  return base as ChainOps;
}

function setup(o: { open: boolean; solUsdc?: number; edinet: Record<string, { status: number; json: unknown }> }) {
  state.resetMemoryState();
  process.env.ANTHROPIC_API_KEY = "test";
  setTradingDepsForTest({ loadSources: async () => ({ items: [], generatedAt: null, catalog: new Map() }) as any });
  const bought: Array<{ key: string; target: any }> = [];
  const clients: string[] = [];
  const free: string[] = [];
  const prompts: string[] = [];
  const calls: string[] = [];
  setSelectDepsForTest({
    chain: (id) => ({ ...stub({ calls }), id, prefix: id === "solana" ? "trading:sol" : "trading", ...(id === "solana" && o.solUsdc !== undefined ? { usdcBalance: async () => o.solUsdc! } : {}) }) as ChainOps,
    x402Client: (_cap, chain) => {
      clients.push(chain.id);
      return { chain: chain.id } as any;
    },
    market: () => ({ open: o.open, reason: o.open ? "US market open" : "weekend", nyDate: "2026-12-22" }),
    edinetFree: async (url: string) => {
      free.push(url);
      const k = Object.keys(o.edinet).find((x) => url.includes(x));
      return k ? o.edinet[k] : { status: 200, json: { date: "x", kept: 0, signals: [] } };
    },
    research: async (all, opts) => {
      // As research() does: what does not fit the budget is skipped.
      let used = 0;
      const list = all.filter((x) => (used + x.target.priceUsd <= opts.perTriggerUsd + 1e-9 ? ((used += x.target.priceUsd), true) : false));
      return {
      bought: list.map(({ key, target }) => {
        bought.push({ key, target: { ...target, paidBy: (opts.client as any)?.chain } });
        const json =
          key === "stocks"
            ? { data: { attributes: { token_prices: { [AAPL]: "250", [MSFT]: "480" }, h24_volume_usd: { [AAPL]: "3900000", [MSFT]: "2500000" }, total_reserve_in_usd: { [AAPL]: "800000", [MSFT]: "600000" }, h24_price_change_percentage: { [AAPL]: "1.2", [MSFT]: "-0.4" }, market_cap_usd: {} } } }
            : key.startsWith("edinet_sec:")
              ? { resolved: { ticker: "AAPL" }, company: { name: "Apple Inc." }, current_reports: [{ form: "8-K", accepted: "2026-12-21T16:05:00-05:00", items: [{ item: "2.02", name: "Results of Operations and Financial Condition" }] }] }
              : { data: [] };
        return { key, json, body: JSON.stringify(json), record: { host: target.host, request: target.request, verdict: "as_described", verdict_reason: "ok", quoted_usd: target.priceUsd, amount_usd: target.priceUsd, tx: "edinetTx", network: target.network, http_status: 200, checks: [] } as any };
      }),
      spentUsd: list.reduce((a, x) => a + x.target.priceUsd, 0),
      pendingUsd: 0,
      skipped: all.filter((x) => !list.includes(x)).map((x) => ({ key: x.key, host: x.target.host, reason: "per-trigger data budget" })),
    };
    },
    claude: () =>
      ({
        beta: {
          messages: {
            parse: async (p: any) => {
              prompts.push(p.messages[0].content);
              const q = p.messages[0].content;
              const parsed = { action: "none", token: "", amount_usd: 0, claims: [
                claimFrom(q, "AAPL filed an 8-K, item 2.02, on 2026-12-21 after the close: results, not yet a trend", "edinet402.AAPL.current_reports.0.items.0.item", "edinet402.AAPL.current_reports.0.accepted", "edinet402.signals.AAPLc.0.signal.form"),
                claimFrom(q, "MSFT has no filings to go on", "edinet402.MSFT.filings"),
              ] };
              return { model: p.model, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 }, content: [], parsed_output: parsed };
            },
          },
        },
      }) as any,
  });
  return { bought, clients, free, prompts, restore: () => delete process.env.ANTHROPIC_API_KEY };
}

test("US market closed: no data is bought for new candidates (tokenized stocks only)", async () => {
  const t = setup({ open: false, edinet: {} });
  try {
    const r = (await selectCycle({ chain: "base" }))!;
    assert.match(r.notes.at(-1)!, /US market closed \(weekend\): tokenized stocks only \(trending and major tokens off\), so no data bought this cycle/);
    assert.equal(t.bought.length, 0);
    assert.equal(t.clients.length, 0, "no paying client is even made");
    assert.equal(t.free.length, 0);
  } finally {
    t.restore();
  }
});

test("market open, trending off: no trending list; the stocks, EDINET402 per stock (paid from Solana), signals, Claude told, used_data recorded", async () => {
  const t = setup({
    open: true,
    edinet: {
      "/api/solana-stocks/AAPL?": { status: 402, json: {} },
      "/api/solana-stocks/MSFT?": { status: 404, json: { error: "no_documents", message: "No tender offer, Schedule 13D/13G or 8-K filing for this company. Not charged." } },
      "signals?date=": { status: 200, json: { date: "any", kept: 1, signals: [{ form: "8-K", published_at: "2026-12-21T16:05:00-05:00", solana_tokens: [{ symbol: "AAPLx" }], reasons: ["8-K item 2.02"] }] } },
    },
  });
  try {
    const r = (await selectCycle({ chain: "base" }))!;
    assert.ok(!t.bought.some((b) => b.key === "trending"), "no trending_pools");
    assert.ok(r.notes.includes("trending tokens off (TRADING_TRENDING)"));
    assert.deepEqual(r.candidates.map((c) => [c.symbol, c.source]), [["AAPLc", "stocks"], ["MSFTc", "stocks"]]);
    // EDINET402: AAPL bought from the Solana wallet; MSFT's 404 is free and given as "no filings".
    const sec = t.bought.filter((b) => b.key.startsWith("edinet_sec:"));
    assert.deepEqual(sec.map((b) => [b.key, b.target.paidBy, b.target.network, b.target.request.url]), [["edinet_sec:AAPLc", "solana", SOLANA_MAINNET, "https://osd.x402jp.com/api/solana-stocks/AAPL?view=full"]]);
    assert.ok(t.clients.includes("solana"), "a Solana paying client for EDINET402 on a Base cycle");
    assert.equal(sec[0].target.reason.probeVerdict, "判定の根拠：許可リスト");
    assert.deepEqual(r.edinet!.companies.map((c) => [c.ticker, c.result]), [["AAPL", "bought"], ["MSFT", "no filings (404, free)"]]);
    const prompt = t.prompts[0];
    assert.match(prompt, /edinet_sec:AAPLc: GET https:\/\/osd\.x402jp\.com\/api\/solana-stocks\/AAPL\?view=full/);
    assert.match(prompt, /`edinet402\.AAPL\.current_reports\.0\.items\.0\.item` = "2\.02"/);
    assert.match(prompt, /`edinet402\.AAPL\.current_reports\.0\.items\.0\.name` = "Results of Operations and Financial Condition"/);
    assert.match(prompt, /edinet_sec:MSFTc: EDINET402[^\n]*\n`edinet402\.MSFT\.filings` = "none: No tender offer/);
    assert.match(prompt, /`edinet402\.signals\.AAPLc\.0\.signal\.form` = "8-K"/);
    assert.match(prompt, /edinet_signals:MSFTc[^\n]*\n`edinet402\.signals\.MSFTc` = "none"/);
    assert.equal(r.decision.citationCheck!.result, "ok");
    assert.deepEqual(r.decision.citations!.map((c) => [c.id, c.seller, c.tx]).slice(0, 2), [["edinet402.AAPL.current_reports.0.items.0.item", "EDINET402", "edinetTx"], ["edinet402.AAPL.current_reports.0.accepted", "EDINET402", "edinetTx"]]);
    assert.equal(r.decision.usedEdinet, true);
    // The next cycle the same New York day reads the filings it bought, not again.
    const again = (await selectCycle({ chain: "base" }))!;
    assert.equal(t.bought.filter((b) => b.key.startsWith("edinet_sec:")).length, 1);
    assert.equal(again.edinet!.companies[0].result, "read earlier today");
  } finally {
    t.restore();
  }
});

test("EDINET402 on a Base cycle: bought below Solana's $5 reserve, down to its own $1 floor", async () => {
  const edinet = { "/api/solana-stocks/AAPL?": { status: 402, json: {} }, "/api/solana-stocks/MSFT?": { status: 404, json: { error: "no_documents", message: "none" } } };
  for (const [solUsdc, bought] of [[4.97, true], [1.005, true], [1.004, false], [0.4, false]] as Array<[number, boolean]>) {
    const t = setup({ open: true, solUsdc, edinet });
    try {
      const r = (await selectCycle({ chain: "base" }))!;
      assert.equal(t.bought.some((b) => b.key === "edinet_sec:AAPLc"), bought, `Solana USDC ${solUsdc}`);
      assert.equal(r.edinet!.notes.some((n) => /EDINET402 is not bought below \$1/.test(n)), !bought);
      assert.ok(t.bought.some((b) => b.key === "stocks"), "Base's own purchases go on");
    } finally {
      t.restore();
    }
  }
  // Everything else on Solana still stops at $5.
  const t = setup({ open: true, solUsdc: 4.97, edinet });
  try {
    const r = (await selectCycle({ chain: "solana" }))!;
    assert.equal(t.bought.length, 0);
    assert.match(r.notes.at(-1)!, /\$5 reserve|\$10 reserve/);
  } finally {
    t.restore();
  }
});
