/** The one check on the production wallets after a deploy that changes the payment packages. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendTransactionMessageInstruction, address, blockhash, compileTransaction, createTransactionMessage, generateKeyPairSigner, getBase64EncodedWireTransaction,
  pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

import { clean, deployCheck, setDeployCheckDepsForTest } from "../trading/deploy-check";
import * as state from "../trading/state";

const NET = { base: "eip155:8453", solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" };
const SECRET = "eyJzaWduYXR1cmUi".repeat(8);

async function setup(o: { simErr?: unknown; badSignature?: boolean; failBase?: boolean; market?: (ms: number) => boolean; busy?: boolean; selectSoon?: boolean } = {}) {
  state.resetMemoryState();
  const wallet = await generateKeyPairSigner();
  const transaction = getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(wallet.address, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 1n }, m),
        (m) => appendTransactionMessageInstruction({ programAddress: address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), data: new Uint8Array([1]) }, m)
      )
    ) as any
  );
  const paid: string[] = [];
  const rpc: Array<{ method: string; params: any[] }> = [];
  const orders: any[] = [];
  setDeployCheckDepsForTest({
    market: (ms) => ({ open: o.market ? o.market(ms) : false, reason: "", nyDate: "" }),
    busy: () => !!o.busy,
    health: () => ({ ok: true, problems: [], at: "", reviewedAt: null, positions: 1, unquoted: 0, store: { ok: true, downSince: null, waiting: 0 } }),
    selectWithin: async () => !!o.selectSoon,
    positions: async () => [{ token: "TokenMint", symbol: "TKN", amount: "1000" }] as any,
    chain: (id) => ({ id, prefix: id === "base" ? "trading" : "trading:sol", tokenBalance: async () => 900n }) as any,
    buy: async (id) => {
      paid.push(id);
      if (id === "base" && o.failBase) throw new Error(`refused PAYMENT-SIGNATURE ${SECRET}`);
      return { record: { http_status: 200, tx: `tx-${id}`, network: NET[id], verdict_reason: "" } as any, paidUsd: 0.005, pendingUsd: 0, quotedUsd: 0.005, body: Buffer.from('{"filings":[1]}') };
    },
    signer: () => (o.badSignature ? ({ address: wallet.address, signTransactions: async () => [{ [wallet.address]: new Uint8Array(64).fill(9) }] } as any) : wallet),
    order: async (a) => (orders.push(a), { requestId: "r", inAmount: a.amount, outAmount: "10000000", transaction }),
    rpc: (async (method: string, params: any[]) => (rpc.push({ method, params }), { value: { err: o.simErr ?? null, unitsConsumed: 7 } })) as any,
  });
  return { paid, rpc, orders, wallet };
}

test("both payments and the sale's signature and simulation; the sale is not sent; it runs once", async () => {
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.join(" "));
  const t = await setup();
  // Anything that reaches the network from here (Jupiter's /execute) fails the test.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any) => assert.fail(`network: ${u}`)) as any;
  try {
    const [a, b] = await Promise.all([deployCheck(), deployCheck()]);
    const [ran, refused] = a.status === 200 ? [a, b] : [b, a];
    assert.equal(ran.status, 200);
    assert.equal(refused.status, 409, "two at once: one runs");
    assert.deepEqual((ran.body.steps as any[]).map((s) => [s.step, s.ok]), [["sell TKN on Solana (not sent)", true], ["pay on Base", true], ["pay on Solana", true]]);
    assert.deepEqual(t.rpc.map((r) => r.method), ["simulateTransaction"]);
    assert.equal(t.rpc[0].params[1].sigVerify, true);
    assert.equal(t.orders[0].amount, "900", "no more than the wallet holds");
    assert.equal(t.orders[0].taker, t.wallet.address);
    const again = await deployCheck();
    assert.equal(again.status, 409);
    assert.equal((again.body.result as any).ok, true, "the first result is kept");
    assert.deepEqual(t.paid, ["base", "solana"], "paid once each");
    const signed = t.rpc[0].params[0] as string;
    assert.ok(!JSON.stringify([ran, again]).includes(signed) && !logs.join().includes(signed), "the signed transaction stays inside");
    assert.equal((await state.getDay(new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10), "trading:sol")).data_usd, 0.005, "counted as data");
  } finally {
    globalThis.fetch = realFetch;
    console.log = log;
  }
});

test("not near a selection, a cycle or the US open: nothing is paid and the one run is kept", async () => {
  for (const o of [{ busy: true }, { selectSoon: true }, { market: () => true }, { market: (ms: number) => ms > Date.now() + 60_000 }]) {
    const t = await setup(o);
    assert.equal((await deployCheck()).status, 425, JSON.stringify(Object.keys(o)));
    assert.deepEqual([t.paid.length, t.orders.length], [0, 0]);
    setDeployCheckDepsForTest({ busy: () => false, selectWithin: async () => false, market: () => ({ open: false, reason: "", nyDate: "" }) });
    assert.equal((await deployCheck()).status, 200);
  }
});

test("a failed step fails the check, the others still run, and no signature leaves in the error", async () => {
  const bad = await setup({ badSignature: true });
  let r = await deployCheck();
  assert.equal(r.status, 500);
  assert.match(JSON.stringify(r.body), /signature does not match/);
  assert.equal(bad.rpc.length, 0, "not simulated");
  assert.deepEqual(bad.paid, ["base", "solana"]);

  await setup({ simErr: { InstructionError: [0, "Custom"] } });
  r = await deployCheck();
  assert.match(JSON.stringify(r.body), /simulation failed/);

  await setup({ failBase: true });
  r = await deployCheck();
  assert.equal(r.status, 500);
  assert.ok(!JSON.stringify(r.body).includes(SECRET) && /\[removed\]/.test(JSON.stringify(r.body)));
  assert.equal(clean(new Error("short")), "short");
});
