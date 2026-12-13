/** The unpaid request before a purchase: a seller's transient 5xx is tried again; a 5xx that stays is "not bought", not a mismatch. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { preflight, PREFLIGHT_RETRY } from "../spbuy/buy";
import { slimPaymentHeader, withSlimPaymentHeader } from "../payment-guard";

PREFLIGHT_RETRY.waitMs = 0;

const req = { method: "GET", url: "https://pro-api.coingecko.com/api/v3/x402/onchain/networks/solana/trending_pools", body: null, values: [] };
const target = { network: "eip155:8453" } as any;
const doc = {
  x402Version: 2,
  error: "Payment required",
  resource: { url: req.url, description: "trending", mimeType: "application/json" },
  accepts: [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x110cdBba7FE6434Ec4CE3464CC523942ad6Fb784", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }],
};
const paid402 = () => new Response(JSON.stringify({ error: "Payment required" }), { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") } });

function seq(...rs: Array<() => Response>) {
  let i = 0;
  const f = (async () => rs[Math.min(i++, rs.length - 1)]()) as unknown as typeof fetch;
  return { f, calls: () => i };
}

test("a 502 then a 402: tried again, and the 402 is read", async () => {
  const s = seq(() => new Response("bad gateway", { status: 502 }), paid402);
  const p = await preflight(req as any, target, s.f);
  assert.equal(p.ok, true);
  assert.equal(s.calls(), 2);
  if (p.ok) assert.equal(p.quoted, 0.005);
});

test("a 5xx three times: not bought, and not counted as an input mismatch", async () => {
  const s = seq(() => new Response("bad gateway", { status: 502 }));
  const p = await preflight(req as any, target, s.f);
  assert.equal(p.ok, false);
  assert.equal(s.calls(), 3);
  if (!p.ok) {
    assert.equal(p.verdict, "not_bought");
    assert.match(p.reason, /HTTP 502 .* 3 times/);
  }
});

test("a 200 then a 402: the unpaid request is tried again, and the 402 is read", async () => {
  const s = seq(() => new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } }), paid402);
  const p = await preflight(req as any, target, s.f);
  assert.equal(s.calls(), 2);
  assert.equal(p.ok, true);
});

test("a 200 three times: not paid, still an input mismatch, with what came back", async () => {
  const s = seq(() => new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } }));
  const p = await preflight(req as any, target, s.f);
  assert.equal(s.calls(), 3);
  assert.equal(p.ok, false);
  if (!p.ok) {
    assert.equal(p.verdict, "input_mismatch");
    assert.match(p.reason, /HTTP 200 on GET, not 402, 3 times \(last: 11 bytes, application\/json\)/);
  }
});

test("a 404 is not tried again and stays an input mismatch", async () => {
  const s = seq(() => new Response("not found", { status: 404 }));
  const p = await preflight(req as any, target, s.f);
  assert.equal(s.calls(), 1);
  assert.equal(p.ok, false);
  if (!p.ok) assert.equal(p.verdict, "input_mismatch");
});


test("a payment header over 6 KB drops the echoed 402 extensions; what was signed is unchanged", () => {
  const payload = { x402Version: 2, payload: { transaction: "T".repeat(664) }, accepted: { network: "solana:x", amount: "5000" }, resource: { url: "https://x" }, extensions: { bazaar: { schema: "s".repeat(5400) } } };
  const big = Buffer.from(JSON.stringify(payload)).toString("base64");
  assert.ok(big.length > 8000);
  const slim = slimPaymentHeader(big);
  assert.ok(slim.length < 2000);
  const back = JSON.parse(Buffer.from(slim, "base64").toString("utf8"));
  assert.equal(back.extensions, undefined);
  assert.deepEqual(back.payload, payload.payload);
  assert.deepEqual(back.accepted, payload.accepted);
  assert.deepEqual(back.resource, payload.resource);
  const small = Buffer.from(JSON.stringify({ ...payload, extensions: { a: 1 } })).toString("base64");
  assert.equal(slimPaymentHeader(small), small, "small headers are left alone");
  const r = withSlimPaymentHeader("https://x", { headers: { "PAYMENT-SIGNATURE": big } });
  assert.equal(new Headers(r.init!.headers).get("PAYMENT-SIGNATURE"), slim);
  assert.equal(r.header, slim);
});

import { research, RETRY_PAID_5XX_MS } from "../trading/research";
RETRY_PAID_5XX_MS.ms = 0;

test("research: a paid call that answers 5xx with no transfer is bought once more; a 4xx is not", async () => {
  const target = { id: "cg", operator: "CoinGecko", operatorKey: "k", host: "pro-api.coingecko.com", url: req.url, description: null, category: "data", priceUsd: 0.005, network: "eip155:8453", request: req, reason: { probeDate: "x", probeVerdict: "C3", probeTx: null, listed: "x" } } as any;
  const run = async (paid: number[]) => {
    let n = 0;
    const client = { fetch: async () => { const st = paid[Math.min(n++, paid.length - 1)]; return new Response(st === 200 ? '{"data":{"id":"x"}}' : "err", { status: st, headers: { "content-type": "application/json" } }); }, lastPaymentHeader: () => null, takeChallenge: () => undefined, walletAddress: "0x1", networks: ["eip155:8453"] } as any;
    const res = await research([{ key: "token_info:ZEC", target }], { client, fetchImpl: (async () => paid402()) as any, perTriggerUsd: 0.05, dailyLeftUsd: 0.5, find: (async () => null) as any });
    return { res, calls: n };
  };
  const a = await run([502, 200]);
  assert.equal(a.calls, 2, "bought once more after the 502");
  assert.match(a.res.bought[0].record.verdict_reason, /second try; the first answered HTTP 502/);
  assert.ok(a.res.bought[0].body);
  const b = await run([404]);
  assert.equal(b.calls, 1, "a 4xx is not bought again");
  const c = await run([502, 502]);
  assert.equal(c.calls, 2, "only once more");
});
