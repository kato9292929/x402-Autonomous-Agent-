/** The Base wallet the card shows: the latest Base select's (a Solana select carries the Solana
 *  wallet), else V1's runs; an address that is not 0x… is never shown as Base's. */
export function baseWallets(selects: Array<{ chain?: string; wallets?: { x402?: string | null; swap?: string | null } | null }>, runs: Array<{ wallets?: { x402?: string | null; swap?: string | null } | null }>): { x402: string; swap: string } | null {
  const evm = (w: { x402?: string | null; swap?: string | null } | null | undefined) => !!w && /^0x[0-9a-fA-F]{40}$/.test(w.x402 ?? "") && /^0x[0-9a-fA-F]{40}$/.test(w.swap ?? w.x402 ?? "");
  const w =
    selects.find((r) => (r.chain ?? "base") === "base" && evm(r.wallets))?.wallets ??
    runs.find((r) => evm(r.wallets))?.wallets ??
    (process.env.CIRCLE_EVM_WALLET_ADDRESS ? { x402: process.env.CIRCLE_EVM_WALLET_ADDRESS, swap: process.env.CIRCLE_EVM_WALLET_ADDRESS } : null);
  return w && evm(w) ? { x402: w.x402!, swap: w.swap ?? w.x402! } : null;
}

