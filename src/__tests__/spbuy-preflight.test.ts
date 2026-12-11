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
