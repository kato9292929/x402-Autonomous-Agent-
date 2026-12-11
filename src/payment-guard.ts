/**
 * Self-payment guard for the buyer leg (T8–T9).
 *
 * Everything here runs *before* a payment is signed. The transport, the 402
 * parsing and the signing itself stay inside @x402/fetch — deliberately, because
 * hand-rolling the 402 loop is how the JIN diagnosis went wrong: x402 v2 carries
 * the challenge in the PAYMENT-REQUIRED header and v1 in the body, and a
 * hand-written parser sees only one of them.
 *
 * Of the three delegation problems, only the session cap is new here:
 *   - key custody   → Circle DCW already holds the key; the agent has a wallet id
 *   - per-call cap  → withinMicroUsdcCap via registerPolicy, applied during
 *                     requirement selection, i.e. structurally before signing
 *   - human sign-off → the existing World ID /approve flow
 *   - session cap   → new (this file)
 */
import type { PaymentRequirements } from "@x402/core/types";

/** Base Sepolia. The testnet demo must never settle anywhere else. */
/**
 * Arc mainnet, CAIP-2. Circle's own L1: USDC is the native gas token, so a
 * payer here holds no third asset for fees.
 *
 * Chain id 5042 needs no entry in any local table. The v2 EVM scheme derives it
 * by parsing the CAIP-2 string (`getEvmChainId` in @x402/evm), and the asset
 * address plus the EIP-712 `name`/`version` arrive in the seller's 402 — so a
 * buyer supports a new EVM chain by registering a signer for it, nothing more.
 */
export const ARC_NETWORK = "eip155:5042";

/**
 * USDC on Arc — the optional ERC-20 interface over the native balance
 * (Arc docs, contract-addresses; same address on mainnet and testnet).
 * Informational here: the amount we actually sign against comes from the 402.
 *
 * CAUTION: this ERC-20 interface uses 6 decimals while Arc's NATIVE USDC gas
 * balance uses 18. They are one balance seen two ways. Read balances through
 * the ERC-20 interface only, and never mix the two precisions.
 */
export const ARC_USDC_ERC20 = "0x3600000000000000000000000000000000000000";

export const TESTNET_NETWORK = "eip155:84532";
export const EXACT_SCHEME = "exact";

export type DeclineReason =
  | "per_call_cap"
  | "session_cap"
  | "human_rejected"
  | "halt_network";

export class PaymentDeclined extends Error {
  constructor(public readonly reason: DeclineReason, message?: string) {
    super(message ?? `payment declined: ${reason}`);
    this.name = "PaymentDeclined";
  }
}

export interface SessionCap {
  /** Cumulative ceiling for this session, in USDC. */
  limit: number;
  /** Spent so far, in USDC. */
  spent: number;
}

export function withinSessionCap(cap: SessionCap, price: number): boolean {
  if (!Number.isFinite(price) || price < 0) return false;
  return cap.spent + price <= cap.limit;
}

/** USDC amount of a requirement, from whichever field the leg carries it in. */
export function priceOf(req: PaymentRequirements): number | undefined {
  const raw =
    (req as { amount?: string }).amount ??
    (req as { maxAmountRequired?: string }).maxAmountRequired;
  if (raw === undefined || raw === null) return undefined;
  try {
    // USDC is 6-decimal on both Base and Solana.
    return Number(BigInt(raw)) / 1e6;
  } catch {
    return undefined;
  }
}

export interface GuardDeps {
  session: SessionCap;
  /** Networks this guard will settle on. Anything else halts. */
  allowedNetworks: string[];
  /** True the first time this payee is seen; drives the approval prompt. */
  isFirstSeen: (payTo: string) => boolean;
  markSeen: (payTo: string) => void;
  /** The existing World ID approval flow. Resolves false when declined. */
  requestApproval: (
    req: PaymentRequirements,
    reason: "first_seen"
  ) => Promise<boolean>;
  /** Append-only record. Called for declines as well as approvals. */
  audit: (entry: Record<string, unknown>) => void;
}

/**
 * Decide whether a payment may proceed.
 *
 * Throws PaymentDeclined to stop the payment; the library then neither signs nor
 * retries. Returns the requirements unchanged when it may go ahead.
 *
 * Note the per-call cap is not re-checked here: registerPolicy has already
 * filtered the requirements before selection, so anything reaching this point is
 * within it. Re-implementing it would give two ceilings that could disagree.
 */
export async function guardPayment(
  req: PaymentRequirements,
  deps: GuardDeps
): Promise<PaymentRequirements> {
  const network = (req as { network?: string }).network ?? "";
  const scheme = (req as { scheme?: string }).scheme ?? "";
  const payTo = (req as { payTo?: string }).payTo ?? "";
  const price = priceOf(req);

  // 1. Network. A mainnet offer during the testnet demo means something is
  //    wrong upstream, so stop the session rather than pay real money.
  if (!deps.allowedNetworks.includes(network) || scheme !== EXACT_SCHEME) {
    deps.audit({ kind: "halt", reason: "halt_network", network, scheme, payTo });
    throw new PaymentDeclined(
      "halt_network",
      `refusing ${scheme || "?"} on ${network || "?"} — allowed: ${deps.allowedNetworks.join(", ")}`
    );
  }

  // An unreadable price cannot be checked against the cap, so it is not paid.
  if (price === undefined) {
    deps.audit({ kind: "decline", reason: "session_cap", note: "unreadable price", payTo });
    throw new PaymentDeclined("session_cap", "payment amount could not be read");
  }

  // 2. Session ceiling.
  if (!withinSessionCap(deps.session, price)) {
    deps.audit({
      kind: "decline",
      reason: "session_cap",
      price,
      spent: deps.session.spent,
      limit: deps.session.limit,
      payTo,
    });
    throw new PaymentDeclined(
      "session_cap",
      `session cap: spent ${deps.session.spent} + ${price} > ${deps.session.limit} USDC`
    );
  }

  // 3. Human sign-off on the first payment to a payee.
  if (deps.isFirstSeen(payTo)) {
    const approved = await deps.requestApproval(req, "first_seen");
    if (!approved) {
      deps.audit({ kind: "decline", reason: "human_rejected", price, payTo });
      throw new PaymentDeclined("human_rejected", `not approved for ${payTo}`);
    }
    deps.markSeen(payTo);
  }

  // Counted at approval rather than on settlement: the ceiling should bound what
  // the agent commits to, and a retry after a lost response must not double-spend
  // the budget.
  deps.session.spent += price;
  deps.audit({ kind: "approved", price, network, payTo, spent: deps.session.spent });
  return req;
}

/**
 * True when `ExactEvmScheme` can actually produce a valid signature for this leg.
 *
 * The scheme builds its EIP-712 domain as `{ name, version }` from `extra` with
 * `verifyingContract` set to the **asset** address
 * (@x402/evm chunk-TRL63EE2.mjs:93). A leg that names a different settlement
 * contract — Circle Gateway's `GatewayWalletBatched` at
 * 0x77777777dcc4d5a8b6e418fd04d8997ef11000ee, which Exa offers on Base, World
 * Chain and Arc — would therefore be signed over a domain that matches neither
 * the token nor the Gateway, and the facilitator rejects it.
 *
 * That fails closed, so no money moves. But a leg we cannot sign must not be
 * selected, and must not be counted as payable: quoting a price the sweep then
 * cannot pay is exactly the kind of number this probe exists to not produce.
 */
export function isSignableLeg(r: PaymentRequirements): boolean {
  const network = String((r as { network?: unknown }).network ?? "");
  if (!network.startsWith("eip155:")) return true; // Solana legs carry no EIP-712 domain
  const extra = (r as { extra?: Record<string, unknown> }).extra;
  const vc = extra?.verifyingContract;
  if (typeof vc !== "string") return true;
  const asset = String((r as { asset?: unknown }).asset ?? "");
  return vc.toLowerCase() === asset.toLowerCase();
}


/**
 * x402 v2 clients (@x402/core) echo the 402's `extensions` (CoinGecko: the Bazaar
 * input/output schema, ~4.9 KB) inside the PAYMENT-SIGNATURE header. With a
 * Solana payment the header came to 8,284 bytes, just over the 8 KB a common
 * server header limit allows, and CoinGecko answered one paid call with
 * "400 Request Header Or Cookie Too Large" (2026-12-11). The echo is optional:
 * the reference server accepts a payload without extensions. Above
 * SLIM_HEADER_BYTES the echo is dropped; everything signed (payload, accepted,
 * resource) is kept unchanged.
 */
export const SLIM_HEADER_BYTES = 6_000;

export function slimPaymentHeader(value: string): string {
  if (value.length <= SLIM_HEADER_BYTES) return value;
  try {
    const doc = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    if (doc?.x402Version !== 2 || !doc.extensions) return value;
    const { extensions: _dropped, ...rest } = doc;
    return Buffer.from(JSON.stringify(rest), "utf8").toString("base64");
  } catch {
    return value;
  }
}

/** The request with its PAYMENT-SIGNATURE header slimmed (see slimPaymentHeader). */
export function withSlimPaymentHeader(input: RequestInfo | URL, init?: RequestInit): { input: RequestInfo | URL; init?: RequestInit; header: string | null } {
  const h = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  const v2 = h.get("PAYMENT-SIGNATURE");
  const header = v2 ?? h.get("X-PAYMENT");
  if (!v2) return { input, init, header };
  const slim = slimPaymentHeader(v2);
  if (slim === v2) return { input, init, header };
  h.set("PAYMENT-SIGNATURE", slim);
  if (input instanceof Request && !init?.headers) return { input: new Request(input, { headers: h }), init, header: slim };
  return { input, init: { ...init, headers: h }, header: slim };
}
