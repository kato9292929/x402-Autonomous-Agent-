/**
 * Uniswap Trading API (https://trade-api.gateway.uniswap.org/v1), classic
 * routing only:
 *   check_approval → (approval tx) → /quote → Permit2 signature → /swap
 * /swap's `data` is sent unchanged; the /order (UniswapX) family is not used.
 */
import { CHAIN_ID } from "./config";

export const TRADE_API = "https://trade-api.gateway.uniswap.org/v1";
/** Kept the same across calls, as the API requires. */
export const ROUTER_VERSION = "2.1.2";
/** Classic routing only: no UniswapX protocols in the request. */
export const CLASSIC_PROTOCOLS = ["V2", "V3", "V4"] as const;

export interface TxRequest {
  to: string;
  from?: string;
  data: string;
  value?: string;
  chainId?: number;
  gasLimit?: string;
}

export interface PermitData {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  values: Record<string, unknown>;
}

export interface QuoteResponse {
  requestId?: string;
  routing: string;
  quote: Record<string, any>;
  permitData: PermitData | null;
}

async function post<T>(path: string, body: unknown, apiKey: string, fetchImpl: typeof fetch): Promise<T> {
  const r = await fetchImpl(`${TRADE_API}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-api-key": apiKey,
      "x-universal-router-version": ROUTER_VERSION,
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`[UNISWAP] ${path}: HTTP ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

export async function checkApproval(
  a: { wallet: string; token: string; amount: string },
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ approval: TxRequest | null; cancel: TxRequest | null }> {
  const r = await post<{ approval: TxRequest | null; cancel: TxRequest | null }>(
    "/check_approval",
    { walletAddress: a.wallet, token: a.token, amount: a.amount, chainId: CHAIN_ID },
    apiKey,
    fetchImpl
  );
  return { approval: r.approval ?? null, cancel: r.cancel ?? null };
}

export async function quote(
  a: { wallet: string; tokenIn: string; tokenOut: string; amount: string; slippagePct: number },
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<QuoteResponse> {
  return post<QuoteResponse>(
    "/quote",
    {
      type: "EXACT_INPUT",
      amount: a.amount,
      tokenInChainId: CHAIN_ID,
      tokenOutChainId: CHAIN_ID,
      tokenIn: a.tokenIn,
      tokenOut: a.tokenOut,
      swapper: a.wallet,
      slippageTolerance: a.slippagePct,
      protocols: [...CLASSIC_PROTOCOLS],
      routingPreference: "BEST_PRICE",
    },
    apiKey,
    fetchImpl
  );
}

/**
 * Transfer fees the quote reports for a token (fee-on-transfer tokens), in bps:
 * the largest buyFeeBps / sellFeeBps on any hop of the route that carries it.
 * null when the route says nothing about fees.
 */
export function transferFeeBps(q: Record<string, any> | null | undefined, token: string): { buy: number; sell: number } | null {
  const t = token.toLowerCase();
  let found = false;
  let buy = 0;
  let sell = 0;
  for (const leg of Array.isArray(q?.route) ? q!.route : []) {
    for (const hop of Array.isArray(leg) ? leg : []) {
      for (const side of [hop?.tokenIn, hop?.tokenOut]) {
        if (!side || String(side.address ?? "").toLowerCase() !== t) continue;
        for (const [k, set] of [["buyFeeBps", (v: number) => (buy = Math.max(buy, v))], ["sellFeeBps", (v: number) => (sell = Math.max(sell, v))]] as const) {
          if (side[k] === undefined || side[k] === null) continue;
          const v = Number(side[k]);
          if (Number.isFinite(v)) {
            found = true;
            set(v);
          }
        }
      }
    }
  }
  return found ? { buy, sell } : null;
}

/** The EIP-712 message for Circle's sign API: Permit2's PermitSingle (or PermitBatch), from /quote's permitData. */
export function permitTypedData(p: PermitData): { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> } {
  const names = Object.keys(p.types).filter((k) => k !== "EIP712Domain");
  // The primary type is the one no other type refers to.
  const referenced = new Set(names.flatMap((k) => p.types[k].map((f) => f.type.replace(/\[\]$/, ""))));
  const primaryType = names.find((k) => !referenced.has(k)) ?? "PermitSingle";
  return { domain: p.domain, types: p.types, primaryType, message: p.values };
}

export async function swap(
  a: { quote: Record<string, any>; signature?: string; permitData?: PermitData | null },
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<TxRequest> {
  const body: Record<string, unknown> = { quote: a.quote, simulateTransaction: true };
  // Both or neither: the API rejects one without the other.
  if (a.permitData) {
    if (!a.signature) throw new Error("permitData without a signature");
    body.signature = a.signature;
    body.permitData = a.permitData;
  }
  const r = await post<{ swap: TxRequest }>("/swap", body, apiKey, fetchImpl);
  const s = r.swap;
  if (!s || !s.to || !s.data || s.data === "0x") throw new Error("[UNISWAP] /swap returned no calldata");
  if (s.chainId !== undefined && Number(s.chainId) !== CHAIN_ID) throw new Error(`[UNISWAP] /swap chainId ${s.chainId}, expected ${CHAIN_ID}`);
  return s;
}
