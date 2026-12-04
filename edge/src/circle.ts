/**
 * Circle Developer-Controlled Wallets over REST, for the Worker.
 *
 * Typed-data signing goes through the same signer AA uses for x402
 * (src/circle/evm-signer.ts createCircleEvmSigner), given an API key and a
 * WebCrypto ciphertext builder instead of process.env. A fresh Entity Secret
 * ciphertext is made for every request, as Circle requires.
 */
import { CIRCLE_API } from "../../src/circle/client";
import { createCircleEvmSigner, type CircleSignerAuth } from "../../src/circle/evm-signer";
import { encryptEntitySecretWeb } from "../../src/circle/web-ciphertext";

export interface CircleCreds {
  apiKey: string;
  entitySecret: string;
}

let publicKey: { apiKey: string; pem: string } | null = null;

export function circleAuth(creds: CircleCreds, fetchImpl: typeof fetch = fetch): CircleSignerAuth {
  return {
    apiKey: creds.apiKey,
    ciphertext: async () => {
      if (!publicKey || publicKey.apiKey !== creds.apiKey) {
        const r = await fetchImpl(`${CIRCLE_API}/config/entity/publicKey`, { headers: { Authorization: `Bearer ${creds.apiKey}` } });
        if (!r.ok) throw new Error(`[CIRCLE] publicKey: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
        publicKey = { apiKey: creds.apiKey, pem: ((await r.json()) as { data: { publicKey: string } }).data.publicKey };
      }
      return encryptEntitySecretWeb(creds.entitySecret, publicKey.pem);
    },
  };
}

export function circleSigner(creds: CircleCreds, walletId: string, address: string, fetchImpl: typeof fetch = fetch) {
  return createCircleEvmSigner(walletId, address as `0x${string}`, "live", circleAuth(creds, fetchImpl));
}

async function call<T>(creds: CircleCreds, method: string, path: string, body: unknown, fetchImpl: typeof fetch): Promise<T> {
  const r = await fetchImpl(`${CIRCLE_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${creds.apiKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`[CIRCLE] ${method} ${path}: HTTP ${r.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** wei (decimal or 0x hex string) → ETH as a decimal string, as Circle's `amount` takes native value. */
export function weiToEth(wei: string | bigint): string {
  const v = typeof wei === "bigint" ? wei : BigInt(wei || "0");
  const whole = v / 10n ** 18n;
  const frac = (v % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export async function contractExecution(
  creds: CircleCreds,
  a: { walletId: string; contractAddress: string; callData: string; valueWei?: string; refId?: string },
  fetchImpl: typeof fetch = fetch
): Promise<{ id: string; state: string }> {
  if (!/^0x([0-9a-fA-F]{2})+$/.test(a.callData)) throw new Error("callData must be non-empty 0x hex");
  const amount = a.valueWei && BigInt(a.valueWei) > 0n ? weiToEth(a.valueWei) : undefined;
  const r = await call<{ data: { id: string; state: string } }>(
    creds,
    "POST",
    "/developer/transactions/contractExecution",
    {
      idempotencyKey: crypto.randomUUID(),
      entitySecretCiphertext: await circleAuth(creds, fetchImpl).ciphertext(),
      walletId: a.walletId,
      contractAddress: a.contractAddress,
      callData: a.callData,
      ...(amount ? { amount } : {}),
      feeLevel: "MEDIUM",
      ...(a.refId ? { refId: a.refId } : {}),
    },
    fetchImpl
  );
  return r.data;
}

export interface CircleTx {
  id: string;
  state: string;
  txHash?: string;
  errorReason?: string;
  errorDetails?: string;
  networkFee?: string;
}

export async function getTransaction(creds: CircleCreds, id: string, fetchImpl: typeof fetch = fetch): Promise<CircleTx> {
  const r = await call<{ data: { transaction: CircleTx } }>(creds, "GET", `/transactions/${encodeURIComponent(id)}`, undefined, fetchImpl);
  return r.data.transaction;
}

const DONE = new Set(["COMPLETE", "CONFIRMED"]);
const FAILED = new Set(["FAILED", "DENIED", "CANCELLED"]);

/** Poll until Circle reports the transaction confirmed or failed, or the time runs out. */
export async function waitForTransaction(
  creds: CircleCreds,
  id: string,
  o: { timeoutMs?: number; intervalMs?: number; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}
): Promise<CircleTx> {
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const until = Date.now() + (o.timeoutMs ?? 180_000);
  let last: CircleTx = { id, state: "UNKNOWN" };
  while (Date.now() < until) {
    last = await getTransaction(creds, id, o.fetchImpl);
    if (FAILED.has(last.state)) return last;
    if (DONE.has(last.state) && last.txHash) return last;
    await sleep(o.intervalMs ?? 3000);
  }
  return last;
}

export interface CircleWallet {
  id: string;
  address: string;
  blockchain: string;
  accountType?: string;
  state?: string;
  walletSetId?: string;
}

export async function getWallet(creds: CircleCreds, id: string, fetchImpl: typeof fetch = fetch): Promise<CircleWallet> {
  return (await call<{ data: { wallet: CircleWallet } }>(creds, "GET", `/wallets/${encodeURIComponent(id)}`, undefined, fetchImpl)).data.wallet;
}

/** One EOA on Base in the given wallet set (EOA: Permit2 needs a plain ECDSA signature; Gas Station would need SCA). */
export async function createSwapWallet(creds: CircleCreds, walletSetId: string, fetchImpl: typeof fetch = fetch): Promise<CircleWallet> {
  const r = await call<{ data: { wallets: CircleWallet[] } }>(
    creds,
    "POST",
    "/developer/wallets",
    {
      idempotencyKey: crypto.randomUUID(),
      entitySecretCiphertext: await circleAuth(creds, fetchImpl).ciphertext(),
      walletSetId,
      blockchains: ["BASE"],
      count: 1,
      accountType: "EOA",
      metadata: [{ name: "AA event swap", refId: "aa-edge-swap" }],
    },
    fetchImpl
  );
  return r.data.wallets[0];
}
