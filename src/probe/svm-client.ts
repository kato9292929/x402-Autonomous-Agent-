/**
 * A Solana-only x402 paying client: the Circle-backed ExactSvmScheme
 * (src/circle/solana-signer.ts, AA's Solana wallet 7PVT…), the caller's budget
 * on each leg's price, and the capture of the payment header we send (so a
 * payment can be found on chain when a seller answers without a settlement
 * header). Legs on any other network are dropped, so it can never pay on Base.
 *
 * Used by Autonomous Trading's Solana chain (src/trading/chains.ts).
 */
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { x402HTTPClient } from "@x402/core/client";
import { registerExactSvmScheme, ExactSvmScheme } from "@x402/svm/exact/client";
import type { TransactionPartialSigner } from "@solana/kit";
import type { PaymentRequirements } from "@x402/core/types";
import { priceOf, withSlimPaymentHeader } from "../payment-guard";

export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

export interface SvmPayingClient {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  lastPaymentHeader: () => string | null;
}

const isSolana = (r: PaymentRequirements) => {
  const n = String((r as { network?: unknown }).network ?? "");
  return n === SOLANA_MAINNET || n === "solana";
};

export function buildSvmPayingClient(o: {
  signer: TransactionPartialSigner;
  /** Budget check on a leg's price (USDC); legs it refuses are never selected. */
  allow: (priceUsd: number) => boolean;
  /** Solana RPC for the payment transaction (the public endpoint rate-limits server traffic). */
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
}): SvmPayingClient {
  const base = new x402Client().registerPolicy((_version: number, reqs: PaymentRequirements[]) =>
    reqs.filter((r) => {
      if (!isSolana(r)) return false;
      const price = priceOf(r);
      if (price === undefined) return false;
      return o.allow(price);
    })
  );
  registerExactSvmScheme(base, { signer: o.signer });
  if (o.rpcUrl) base.register("solana:*", new ExactSvmScheme(o.signer, { rpcUrl: o.rpcUrl }));
  const http = new x402HTTPClient(base);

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
