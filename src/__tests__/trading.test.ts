/**
 * The event-driven agent's pure parts and the swap step against mocked
 * Uniswap / Circle / Base RPC. No network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { decodeV3Swap, hmacHex, parseAlchemy, verifyAlchemySignature } from "../trading/alchemy";
import { decide } from "../trading/decide";
import { pointAtWeth, RESEARCH } from "../trading/research";
import { executeSwap } from "../trading/swap";
import { permitTypedData } from "../trading/uniswap";
import { weiToEth } from "../trading/circle";
import { settings, USDC, WETH, V3_SWAP_TOPIC } from "../trading/config";
import type { Bought } from "../trading/research";
import type { Target } from "../spbuy/select";

const POOL = "0x6c561b446416e1a00e8e93e221854d6ea4171372";
const word = (v: bigint) => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, "0");

test("Alchemy signature: HMAC-SHA256 hex of the raw body", async () => {
  const body = JSON.stringify({ a: 1 });
  const sig = nodeCrypto.createHmac("sha256", "k").update(body).digest("hex");
  assert.equal(await hmacHex("k", body), sig);
  assert.equal(await verifyAlchemySignature(body, sig, "k"), true);
  assert.equal(await verifyAlchemySignature(body, sig.toUpperCase(), "k"), true);
  assert.equal(await verifyAlchemySignature(body + " ", sig, "k"), false);
  assert.equal(await verifyAlchemySignature(body, sig, undefined), false);
  assert.equal(await verifyAlchemySignature(body, null, "k"), false);
});

test("v3 Swap log: USDC into the pool is a WETH buy (+1), out of it a sell (-1)", () => {
  const data = "0x" + word(-40n * 10n ** 18n) + word(120_000n * 10n ** 6n) + "0".repeat(64 * 5);
  assert.deepEqual(decodeV3Swap(data), { amount0: -40n * 10n ** 18n, amount1: 120_000n * 10n ** 6n });
  const payload = {
    type: "GRAPHQL",
    event: {
      data: {
        block: {
          number: 7,
          logs: [
            { data, topics: [V3_SWAP_TOPIC], account: { address: POOL }, transaction: { hash: "0xb1" } },
            { data: "0x" + word(10n ** 18n) + word(-3_000n * 10n ** 6n) + "0".repeat(320), topics: [V3_SWAP_TOPIC], account: { address: POOL }, transaction: { hash: "0xs1" } },
            { data, topics: [V3_SWAP_TOPIC], account: { address: "0x" + "1".repeat(40) }, transaction: { hash: "0xother" } },
            { data, topics: ["0xdead"], account: { address: POOL }, transaction: { hash: "0xnotswap" } },
          ],
        },
      },
    },
  };
  const ev = parseAlchemy(payload, [POOL]);
  assert.deepEqual(ev.map((e) => [e.tx, e.usd, e.direction]), [["0xb1", 120000, 1], ["0xs1", 3000, -1]]);
});

test("Address Activity: the USDC leg of a transaction gives size and side", () => {
  const payload = {
    type: "ADDRESS_ACTIVITY",
    event: {
      network: "BASE_MAINNET",
      activity: [
        { hash: "0xt1", fromAddress: "0xuser", toAddress: POOL, value: 75000, asset: "USDC", category: "token", rawContract: { address: USDC.toLowerCase(), rawValue: "0x" + (75_000n * 10n ** 6n).toString(16), decimals: 6 } },
        { hash: "0xt1", fromAddress: POOL, toAddress: "0xuser", value: 25, asset: "WETH", category: "token", rawContract: { address: WETH.toLowerCase(), rawValue: "0x1", decimals: 18 } },
        { hash: "0xt2", fromAddress: POOL, toAddress: "0xuser", value: 60000, asset: "USDC", category: "token", rawContract: { address: USDC.toLowerCase(), decimals: 6 } },
      ],
    },
  };
  assert.deepEqual(parseAlchemy(payload, [POOL]).map((e) => [e.tx, e.usd, e.direction]), [["0xt1", 75000, 1], ["0xt2", 60000, -1]]);
});

test("settings: defaults from the instructions; slippage never above 5%", () => {
  const s = settings({});
  assert.equal(s.dryRun, true);
  assert.deepEqual([s.minEventUsd, s.cooldownMs, s.dataPerTriggerUsd, s.dataDailyUsd, s.swapMaxUsd, s.swapDailyMaxUsd, s.slippagePct, s.quoteMaxAgeMs, s.reviewAfterSec], [50000, 1_800_000, 0.05, 0.5, 5, 20, 0.5, 30_000, 3600]);
  assert.deepEqual(s.pools, [POOL]);
  assert.equal(s.reserveUsdc, 10);
  assert.equal(settings({ TRADING_DRY_RUN: "false" }).dryRun, false);
  assert.equal(settings({ TRADING_DRY_RUN: "False" }).dryRun, true);
  assert.equal(settings({ TRADING_SLIPPAGE_PCT: "30" }).slippagePct, 5);
});

const target = (over: Partial<Target>): Target => ({
  id: "x", operator: "op", operatorKey: "op", host: "pro-api.coingecko.com", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools",
  description: null, category: "search", priceUsd: 0.005, network: "eip155:8453",
  request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools?query=weth&network=eth&page=1", query: { query: "weth", network: "eth", page: "1" }, body: null, values: [{ in: "query", name: "network", value: "eth", from: "definition example" }] },
  reason: { probeDate: "2026-11-30", probeVerdict: "C3", probeTx: null, listed: "x" },
  ...over,
});

test("research requests: Seller Probe's, pointed at WETH on Base, changed inputs in values", () => {
  const pools = pointAtWeth(target({}), RESEARCH.find((s) => s.key === "pools")!);
  const u = new URL(pools.request.url);
  assert.equal(u.searchParams.get("network"), "base");
  assert.equal(u.searchParams.get("page"), "1");
  assert.deepEqual(pools.request.values!.filter((v) => v.name === "network").map((v) => v.value), ["base"]);

  const tok = target({ url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973", request: { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/base/tokens/0xc0634090f2fe6c6d75e61be2b949464abb498973?include=top_pools", body: null, values: [] } });
  const spec = RESEARCH.find((s) => s.key === "token")!;
  assert.ok(spec.match(tok));
  assert.match(pointAtWeth(tok, spec).request.url, /\/tokens\/0x4200000000000000000000000000000000000006\?include=top_pools$/);

  const f = target({ host: "agent402.tools", url: "https://agent402.tools/api/perp-funding", request: { method: "POST", url: "https://agent402.tools/api/perp-funding", body: { coin: "BTC", limit: 24 }, values: [] } });
  const fr = pointAtWeth(f, RESEARCH.find((s) => s.key === "funding")!);
  assert.deepEqual(fr.request.body, { coin: "ETH", limit: 24 });
  // Only inputs the seller takes are changed: Exa's body gains no "coin".
  const exa = target({ host: "api.exa.ai", url: "https://api.exa.ai/search", request: { method: "POST", url: "https://api.exa.ai/search", body: { query: "example search query", numResults: 10, type: "auto" }, values: [] } });
  assert.deepEqual(pointAtWeth(exa, RESEARCH.find((s) => s.key === "news")!).request.body, { query: "Ethereum ETH price news", numResults: 5, type: "auto" });
});

const rec = (verdict: string, host = "pro-api.coingecko.com") =>
  ({ verdict, verdict_reason: verdict === "as_described" ? "ok" : "fail: x", host, operator: host, url: `https://${host}/p`, amount_usd: 0.005, quoted_usd: 0.005, request: { method: "GET", url: `https://${host}/p`, body: null, values: [] } }) as any;
const poolsJson = {
  data: [{ attributes: { address: POOL, name: "WETH / USDC 0.3%", base_token_price_usd: "3000.5", transactions: { h1: { buys: 80, sells: 20 } } }, relationships: { base_token: { data: { id: "base_" + WETH.toLowerCase() } } } }],
};
const tokenJson = { data: { attributes: { price_usd: "3001.2" } } };
const ev = (usd: number, direction: 1 | -1) => ({ source: "alchemy" as const, pool: POOL, tx: "0x1", usd, direction });
const boughtOk = (): Bought[] => [
  { key: "pools", record: rec("as_described"), json: poolsJson, body: JSON.stringify(poolsJson) },
  { key: "token", record: rec("as_described"), json: tokenJson, body: JSON.stringify(tokenJson) },
  { key: "news", record: rec("as_described", "api.exa.ai"), json: { results: [] }, body: '{"results":[]}' },
];

/** A stand-in for the Anthropic client: records the request, returns what it is told. */
function fakeClaude(reply: { parsed?: unknown; stop?: string; model?: string; fallback?: boolean; throws?: Error }) {
  const calls: any[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (params: any) => {
          calls.push(params);
          if (reply.throws) throw reply.throws;
          return {
            model: reply.model ?? params.model,
            stop_reason: reply.stop ?? "end_turn",
            stop_details: reply.stop === "refusal" ? { category: "cyber" } : null,
            usage: { input_tokens: 1234, output_tokens: 210, iterations: reply.fallback ? [{ type: "message" }, { type: "fallback_message" }] : [{ type: "message" }] },
            content: [{ type: "text", text: JSON.stringify(reply.parsed ?? {}) }],
            parsed_output: reply.parsed ?? null,
          };
        },
      },
    },
  };
  return { client: client as any, calls };
}
const llmOpts = (client: any) => ({ client, model: "claude-opus-5-5", effort: "high" as const, caps: { swapMaxUsd: 5, swapLeftTodayUsd: 20, slippagePct: 0.5 }, balances: { usdc: 10, weth: 0 } });

test("decide: Claude gets the trigger and every body unedited, and its JSON is the decision", async () => {
  const { client, calls } = fakeClaude({ parsed: { action: "buy", amount_usd: 2.345, reason: "80% buys in the hour", used_data: ["pools", "token"], unused_data: [{ key: "news", why: "empty" }] } });
  const d = await decide(ev(300_000, 1), boughtOk(), POOL, llmOpts(client));
  assert.equal(d.action, "buy");
  assert.equal(d.sizeUsd, 2.35);
  assert.deepEqual(d.usedData, ["pools", "token"]);
  assert.deepEqual(d.unusedData, [{ key: "news", why: "empty" }]);
  assert.equal(d.market.priceUsd, 3001.2);
  const req = calls[0];
  assert.equal(req.model, "claude-opus-5-5");
  assert.equal(req.output_config.effort, "high");
  assert.ok(req.output_config.format, "structured output schema");
  assert.equal(req.fallbacks, "default");
  const user = req.messages[0].content as string;
  assert.ok(user.includes(JSON.stringify(poolsJson)) && user.includes(JSON.stringify(tokenJson)), "bodies passed as they came");
  assert.match(user, /"swap_usd":300000/);
  assert.match(user, /"per_swap_cap_usd":5/);
  // Recorded: input, output, model.
  assert.equal(d.llm!.modelRequested, "claude-opus-5-5");
  assert.equal(d.llm!.modelServed, "claude-opus-5-5");
  assert.equal(d.llm!.input.user, user);
  assert.match(d.llm!.output!, /"action":"buy"/);
  assert.deepEqual(d.llm!.usage, { inputTokens: 1234, outputTokens: 210 });
});

test("decide: Claude's hold, a refusal, a failed call and a fallback model are all recorded", async () => {
  let f = fakeClaude({ parsed: { action: "hold", amount_usd: 0, reason: "mixed", used_data: ["pools"], unused_data: [] } });
  assert.equal((await decide(ev(300_000, 1), boughtOk(), POOL, llmOpts(f.client))).action, "hold");
  f = fakeClaude({ stop: "refusal" });
  const r = await decide(ev(300_000, 1), boughtOk(), POOL, llmOpts(f.client));
  assert.equal(r.action, "hold");
  assert.match(r.reason, /declined \(cyber\)/);
  f = fakeClaude({ throws: new Error("overloaded") });
  const e = await decide(ev(300_000, 1), boughtOk(), POOL, llmOpts(f.client));
  assert.equal(e.action, "hold");
  assert.equal(e.llm!.error, "overloaded");
  f = fakeClaude({ parsed: { action: "sell", amount_usd: 1, reason: "x", used_data: [], unused_data: [] }, model: "claude-opus-5", fallback: true });
  const fb = await decide(ev(300_000, -1), boughtOk(), POOL, llmOpts(f.client));
  assert.equal(fb.llm!.modelServed, "claude-opus-5");
  assert.equal(fb.llm!.fallback, true);
  f = fakeClaude({ parsed: { action: "buy", amount_usd: 0, reason: "x", used_data: [], unused_data: [] } });
  assert.equal((await decide(ev(300_000, 1), boughtOk(), POOL, llmOpts(f.client))).action, "hold", "buy with no amount is not a trade");
});

test("decide: no Claude call when data failed its checks, none was bought, or there is no price", async () => {
  const f = fakeClaude({ parsed: { action: "buy", amount_usd: 1, reason: "x", used_data: [], unused_data: [] } });
  const failed: Bought[] = [...boughtOk(), { key: "funding", record: rec("not_as_described", "agent402.tools"), json: {}, body: "{}" }];
  const d = await decide(ev(900_000, 1), failed, POOL, llmOpts(f.client));
  assert.equal(d.action, "hold");
  assert.match(d.reason, /content check not passed: funding/);
  assert.equal((await decide(ev(900_000, 1), [], POOL, llmOpts(f.client))).reason, "no data bought");
  const noPrice: Bought[] = [{ key: "news", record: rec("as_described", "api.exa.ai"), json: {}, body: "{}" }];
  assert.equal((await decide(ev(900_000, 1), noPrice, POOL, llmOpts(f.client))).reason, "no WETH price in the data");
  assert.equal(f.calls.length, 0);
});

test("Permit2 typed data: PermitSingle as the primary type; wei → ETH for Circle's amount", () => {
  const p = permitTypedData({
    domain: { name: "Permit2", chainId: 8453, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" },
    types: {
      PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" }, { name: "sigDeadline", type: "uint256" }],
      PermitDetails: [{ name: "token", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }],
    },
    values: { details: {}, spender: "0x", sigDeadline: "1" },
  });
  assert.equal(p.primaryType, "PermitSingle");
  assert.equal(weiToEth("0x0"), "0");
  assert.equal(weiToEth("1000000000000000"), "0.001");
  assert.equal(weiToEth(1_500_000_000_000_000_000n), "1.5");
});

// ── swap step against mocks ──────────────────────────────────────────────────

const WALLET = "0x" + "ab".repeat(20);
const ROUTER = "0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40";
const CALLDATA = "0x3593564c" + "11".repeat(100);

function mocks(o: { approval?: boolean; routing?: string; priceImpact?: number; balance?: bigint } = {}) {
  const calls: Array<{ url: string; body: any }> = [];
  const pk = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    if (url.endsWith("/check_approval")) return json({ approval: o.approval ? { to: USDC, data: "0x095ea7b3" + "00".repeat(64), value: "0x0" } : null, cancel: null });
    if (url.endsWith("/quote"))
      return json({
        requestId: "r1", routing: o.routing ?? "CLASSIC",
        quote: { input: { amount: body.amount, token: body.tokenIn }, output: { amount: "333000000000000", token: body.tokenOut }, priceImpact: o.priceImpact ?? 0.02, routeString: "USDC → WETH (V3 0.3%)", gasFeeUSD: "0.01" },
        permitData: { domain: { name: "Permit2", chainId: 8453, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" }, types: { PermitSingle: [{ name: "details", type: "PermitDetails" }], PermitDetails: [{ name: "token", type: "address" }] }, values: { details: { token: USDC } } },
      });
    if (url.endsWith("/swap")) return json({ swap: { to: ROUTER, from: WALLET, data: CALLDATA, value: "0x00", chainId: 8453 } });
    if (url.endsWith("/config/entity/publicKey")) return json({ data: { publicKey: pk } });
    if (url.endsWith("/developer/transactions/contractExecution")) return json({ data: { id: `ctx-${calls.filter((c) => c.url.endsWith("contractExecution")).length}`, state: "INITIATED" } });
    if (url.includes("/transactions/ctx-")) return json({ data: { transaction: { id: url.split("/").pop(), state: "COMPLETE", txHash: "0x" + "cd".repeat(32) } } });
    if (url.includes("rpc")) {
      if (body.method === "eth_call") return json({ result: "0x" + (o.balance ?? 10n ** 12n).toString(16) });
      if (body.method === "eth_getTransactionReceipt") {
        const me = "0x" + WALLET.slice(2).padStart(64, "0");
        const other = "0x" + "9".repeat(64);
        const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
        return json({ result: { status: "0x1", blockNumber: "0x10", gasUsed: "0x30d40", effectiveGasPrice: "0x3b9aca00", logs: [
          { address: USDC, topics: [T, me, other], data: "0x" + (1_000_000n).toString(16) },
          { address: WETH, topics: [T, other, me], data: "0x" + (333_000_000_000_000n).toString(16) },
        ] } });
      }
    }
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;
  const signed: any[] = [];
  const signer = { address: WALLET as `0x${string}`, signTypedData: async (m: any) => { signed.push(m); return ("0x" + "ee".repeat(65)) as `0x${string}`; } };
  return { calls, fetchImpl, signer, signed };
}

const deps = (m: ReturnType<typeof mocks>, dryRun: boolean) => ({
  creds: { apiKey: "TEST:id:secret", entitySecret: "ab".repeat(32) },
  walletId: "w-swap", wallet: WALLET, signer: m.signer as any, uniswapKey: "uk", rpcUrl: "https://rpc.test",
  slippagePct: 0.5, quoteMaxAgeMs: 30_000, dryRun, fetchImpl: m.fetchImpl, waitOpts: { intervalMs: 1, sleep: async () => {} },
});

test("swap, dry run: check_approval → quote (classic only) → Permit2 signed → /swap; nothing sent", async () => {
  const m = mocks({ approval: true });
  const r = await executeSwap({ side: "buy", usd: 1, priceUsd: 3000 }, deps(m, true));
  assert.equal(r.error, undefined);
  assert.equal(r.amountIn, "1000000");
  assert.deepEqual(r.approval, { needed: true, sent: false });
  assert.equal(r.permitSigned, true);
  assert.equal(m.signed[0].primaryType, "PermitSingle");
  assert.deepEqual(r.calldata, { to: ROUTER, bytes: (CALLDATA.length - 2) / 2, valueWei: "0" });
  const q = m.calls.find((c) => c.url.endsWith("/quote"))!.body;
  assert.deepEqual(q.protocols, ["V2", "V3", "V4"]);
  assert.equal(q.slippageTolerance, 0.5);
  assert.equal(q.tokenIn, USDC);
  const s = m.calls.find((c) => c.url.endsWith("/swap"))!.body;
  assert.ok(s.signature && s.permitData, "signature and permitData together");
  assert.equal(m.calls.filter((c) => c.url.endsWith("contractExecution")).length, 0, "nothing sent in a dry run");
});

test("swap, live: approval and swap via Circle contract execution; /swap data unchanged; confirmed by receipt", async () => {
  const m = mocks({ approval: true });
  const r = await executeSwap({ side: "buy", usd: 1, priceUsd: 3000 }, deps(m, false));
  assert.equal(r.error, undefined);
  const sends = m.calls.filter((c) => c.url.endsWith("contractExecution")).map((c) => c.body);
  assert.equal(sends.length, 2);
  assert.equal(sends[0].contractAddress, USDC); // approval
  assert.equal(sends[1].contractAddress, ROUTER);
  assert.equal(sends[1].callData, CALLDATA, "data sent unchanged");
  assert.equal(sends[1].amount, undefined, "no native value for a USDC → WETH swap");
  assert.equal(sends[1].walletId, "w-swap");
  assert.ok(sends[1].entitySecretCiphertext && sends[0].entitySecretCiphertext !== sends[1].entitySecretCiphertext, "fresh ciphertext per request");
  assert.equal(r.circle!.state, "COMPLETE");
  assert.deepEqual(r.receipt, { ok: true, block: 16, gasEth: 0.0002, amountIn: "1000000", amountOut: "333000000000000" });
  assert.ok(Math.abs(r.fillPriceUsd! - 1 / 0.000333) < 1e-6);
});

test("swap refuses: non-classic routing, price impact above slippage, too little balance", async () => {
  let m = mocks({ routing: "DUTCH_V2" });
  assert.match((await executeSwap({ side: "buy", usd: 1, priceUsd: 3000 }, deps(m, false))).error!, /only CLASSIC/);
  m = mocks({ priceImpact: 1.2 });
  assert.match((await executeSwap({ side: "buy", usd: 1, priceUsd: 3000 }, deps(m, false))).error!, /price impact 1.2%/);
  m = mocks({ balance: 10n });
  const r = await executeSwap({ side: "buy", usd: 1, priceUsd: 3000 }, deps(m, false));
  assert.match(r.error!, /below 1000000/);
  assert.equal(m.calls.filter((c) => c.url.endsWith("contractExecution")).length, 0);
});
