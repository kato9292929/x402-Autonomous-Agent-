/** Types of the paying clients, apart from probe/client.ts so code that pays on Base only (src/trading, src/spbuy/buy.ts) does not load the Solana client. */

import type { PaymentRequirements } from "@x402/core/types";
export interface ObservedChallenge {
  x402Version: number;
  /** Every network the seller offered. */
  offeredNetworks: string[];
  /** Cheapest price on a network this wallet can pay, in USDC. */
  quotedUsdc?: number;
  accepts: PaymentRequirements[];
}

export interface ProbeClient {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** The 402 seen for the most recent request, cleared before each call. */
  takeChallenge: () => ObservedChallenge | undefined;
  walletAddress: string;
  /** Solana payer, when the Circle Solana wallet is configured. */
  solanaAddress?: string;
  /** Networks this client can actually settle on. */
  networks?: string[];
  /**
   * The payment header (PAYMENT-SIGNATURE / X-PAYMENT) sent with the most
   * recent paid request, so a payment can be found on chain when the seller
   * answers without a settlement header.
   */
  lastPaymentHeader?: () => string | null;
  /** The most the next payment may be (a trusted seller's per-call cap); the client refuses to sign above it. */
  setCallCap?: (usd: number) => void;
}
