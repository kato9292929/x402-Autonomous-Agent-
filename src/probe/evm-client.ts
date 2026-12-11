/**
 * The Base (EVM) x402 paying client: the Circle-backed ExactEvmScheme, the
 * policy that drops legs we cannot sign or price and applies the caller's
 * budget, and the capture of the payment header we send (so a payment can be
 * found on chain when a seller answers without a settlement header).
 *
 * Shared by buildProbeClient (Railway: it adds the Solana and Arc legs through
 * `extend`) and Autonomous Trading (src/trading), which
 * pays on Base only. No process.env, no node-only modules.
 */
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { x402HTTPClient } from "@x402/core/client";
import { ExactEvmScheme, type ClientEvmSigner } from "@x402/evm";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { isSignableLeg, priceOf, withSlimPaymentHeader } from "../payment-guard";

export type Selector = (version: number, reqs: PaymentRequirements[]) => PaymentRequirements;

export interface EvmPayingClient {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** The PAYMENT-SIGNATURE / X-PAYMENT header sent with the most recent paid request. */
  lastPaymentHeader: () => string | null;
}

export function buildEvmPayingClient(o: {
  signer: ClientEvmSigner;
  /** Budget check on a leg's price (USDC); legs it refuses are never selected. */
  allow: (priceUsd: number) => boolean;
  selector?: Selector;
  /** Register further legs (Solana, Arc) on the same client before it is wrapped. */
  extend?: (client: x402Client) => void;
  /** Sees every 402 before payment. */
  onPaymentRequired?: (pr: PaymentRequired) => void;
  fetchImpl?: typeof fetch;
}): EvmPayingClient {
  const scheme = new ExactEvmScheme(o.signer);
  const base = new x402Client(o.selector)
    .register("eip155:8453", scheme)
    .registerV1("base", scheme)
    .registerPolicy((_version: number, reqs: PaymentRequirements[]) =>
      reqs.filter((r) => {
        // A leg this scheme cannot sign is dropped before the budget is even
        // consulted, so it can never be selected — including at accepts[0],
        // where the default selector would otherwise take it.
        if (!isSignableLeg(r)) return false;
        const price = priceOf(r);
        if (price === undefined) return false; // 読めない金額は払わない
        return o.allow(price);
      })
    );
  o.extend?.(base);

  const http = new x402HTTPClient(base).onPaymentRequired(async (ctx) => {
    o.onPaymentRequired?.(ctx.paymentRequired);
    // No headers returned → proceed to the normal payment path.
  });

  // Keep the payment header we send: the paid retry carries it.
  let sentHeader: string | null = null;
  const inner = o.fetchImpl ?? fetch;
  const capturing: typeof fetch = async (input, init) => {
    // A large header has the echoed 402 extensions dropped (slimPaymentHeader).
    const slim = withSlimPaymentHeader(input, init);
    if (slim.header) sentHeader = slim.header;
    return inner(slim.input, slim.init);
  };
  const paying = wrapFetchWithPayment(capturing, http);
  return {
    fetch: async (input, init) => {
      sentHeader = null;
      return paying(input, init);
    },
    lastPaymentHeader: () => sentHeader,
  };
}
