/**
 * The chain layer of Autonomous Trading V2 (2026-12-07). The select cycle,
 * Claude's pick, the caps, the exit rules and the records are the same on every
 * chain; what differs is behind ChainOps:
 *
 *   base    data paid from 0xAE7C… (Circle EVM, x402 on Base); swaps on Uniswap's
 *           Trading API, KyberSwap when Uniswap has no route; Base RPC
 *   solana  data paid from 7PVT… (Circle Solana, x402 on Solana); swaps on
 *           Jupiter Swap API V2 (Order & Execute, the transaction signed by
 *           Circle); valuation by Jupiter quotes; tokenized stocks are Backed's
 *           xStocks (Token-2022), listed from Backed's public API
 *
 * TRADING_CHAINS picks the chains that run (default "base,solana"). Base keeps
 * the Upstash keys it had before the chain layer; Solana's are prefixed
 * `trading:sol:`.
 */
import { createCircleEvmSigner } from "../circle/evm-signer";
import { getCircleSolanaSignerFromEnv } from "../circle/solana-signer";
import { buildSvmPayingClient, SOLANA_MAINNET } from "../probe/svm-client";
import type { ProbeClient } from "../probe/types";
import type { Target } from "../spbuy/select";
import { DEFAULT_POOL, STOCK_TOKENS, USDC, WETH, type Settings } from "./config";
import { creds, usdcBalance as baseUsdcBalance, wallet as baseWallet, x402Client as baseX402Client } from "./agent";
import { erc20Balance, poolPriceUsd } from "./chain";
import { sellability as evmSellability, type Sellability, type TokenRef } from "./trending";
import { maxTrustedPerCallUsd } from "./trusted";
import { firstQuote, orderFrom, swapVia, type Venue } from "./venue";
import { isTokenizedStock } from "./market";
import { toUnits, type SwapRecord, type TokenSwapPlan } from "./swap";
import * as jup from "./jupiter";

export type ChainId = "base" | "solana";

export const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const WSOL = jup.SOL_MINT;
const PER_CALL_DATA_CAP_USD = 0.01;

export interface Token2022Read {
  program: "spl-token" | "spl-token-2022" | string;
  extensions: string[];
  paused: boolean | null;
  permanentDelegate: string | null;
  freezeAuthority: string | null;
  transferHookProgram: string | null;
  scaledUiMultiplier: string | null;
}

export interface ChainOps {
  id: ChainId;
  /** CoinGecko onchain network id. */
  network: "base" | "solana";
  label: string;
  usdc: string;
  quotes: Set<string>;
  norm: (a: string) => string;
  /** Upstash key prefix: Base keeps "trading", Solana "trading:sol". */
  prefix: string;
  explorerTx: (tx: string) => string;
  reserveUsdc: number;
  /** Native coin kept for fees and token-account rent (Solana: SOL). */
  reserveNative: { symbol: string; amount: number } | null;
  wallet(): { id: string; address: string } | null;
  usdcBalance(): Promise<number | null>;
  nativeBalance(): Promise<number | null>;
  tokenBalance(token: string): Promise<bigint | null>;
  /** x402 paying client capped at `capUsd`, or null when the wallet is not configured. */
  x402Client(capUsd: number): ProbeClient | null;
  /** Seller Probe's CoinGecko request, set to pay on this chain. */
  dataTarget(base: Target): Target;
  /** Round trip in quotes at `testUsd` (default TRADING_SELL_TEST_USD): buy that much, sell what it buys. */
  sellability(token: TokenRef, testUsd?: number): Promise<Sellability>;
  /** The USDC a position would sell for now, on its venue (then the other). */
  quoteBack(token: string, amount: string, venue?: Venue): Promise<{ valueUsd: number | null; venue: Venue | null; error: string | null }>;
  /** One swap; a string when it cannot be attempted (not configured). */
  swap(plan: TokenSwapPlan, venue: Venue, dryRun: boolean): Promise<SwapRecord | string>;
  gasUsd(rec: SwapRecord): Promise<number | null>;
  isStock(t: TokenRef): boolean;
  /** Whether tokenized stocks may be bought on this chain at all (Solana's xStocks: TRADING_SOL_STOCKS). */
  stocksAllowed: boolean;
  /** Load what isStock needs (Solana: Backed's xStocks list, cached a day). */
  prepare?(): Promise<void>;
  /** The tokenized stocks this cycle may consider, or why none. */
  stocks(): Promise<{ tokens: Array<{ address: string; symbol: string }>; note: string | null }>;
  /** Token-2022 facts (Solana only). */
  tokenFacts?(token: string): Promise<Token2022Read | null>;
  venues: Venue[];
}

const env = () => process.env;

/* ── Base ─────────────────────────────────────────────────────────────────── */

export function baseOps(cfg: Settings): ChainOps {
  const lower = (a: string) => a.toLowerCase();
  return {
    id: "base",
    network: "base",
    label: "Base",
    usdc: USDC,
    quotes: new Set([USDC.toLowerCase(), WETH.toLowerCase()]),
    norm: lower,
    prefix: "trading",
    explorerTx: (tx) => `https://basescan.org/tx/${tx}`,
    reserveUsdc: cfg.reserveUsdc,
    reserveNative: cfg.reserveEth > 0 ? { symbol: "ETH", amount: cfg.reserveEth } : null,
    wallet: baseWallet,
    usdcBalance: async () => {
      const w = baseWallet();
      return w ? baseUsdcBalance(cfg, w.address) : null;
    },
    nativeBalance: async () => {
      const w = baseWallet();
      return w ? ethBalance(cfg.baseRpc, w.address).catch(() => null) : null;
    },
    tokenBalance: async (token) => {
      const w = baseWallet();
      return w ? erc20Balance(cfg.baseRpc, token, w.address).catch(() => null) : null;
    },
    x402Client: (cap) => baseX402Client(cap),
    dataTarget: (t) => t,
    sellability: (token, testUsd) => {
      const w = baseWallet();
      return evmSellability(token, { testUsd: testUsd ?? cfg.filters.sellTestUsd, maxLossPct: cfg.filters.maxRoundTripLossPct, slippagePct: cfg.tokenSlippagePct, wallet: w?.address ?? "", uniswapKey: env().UNISWAP_API_KEY ?? null });
    },
    quoteBack: async (token, amount, venue) => {
      const w = baseWallet();
      if (!w) return { valueUsd: null, venue: null, error: "wallet not configured" };
      const { q, tried } = await firstQuote(orderFrom(venue), { tokenIn: token, tokenOut: USDC, amount, wallet: w.address, slippagePct: cfg.tokenSlippagePct, uniswapKey: env().UNISWAP_API_KEY ?? null });
      return q ? { valueUsd: Number(q.amountOut) / 1e6, venue: q.venue, error: null } : { valueUsd: null, venue: null, error: tried.map((t) => `${t.venue}: ${t.reason}`).join("; ") };
    },
    swap: async (plan, venue, dryRun) => {
      const w = baseWallet();
      const c = creds();
      if (!w || !c || !env().UNISWAP_API_KEY) return "wallet, Circle credentials or UNISWAP_API_KEY not configured";
      return swapVia(venue, plan, {
        creds: c,
        walletId: w.id,
        wallet: w.address,
        signer: createCircleEvmSigner(w.id, w.address as `0x${string}`, "live"),
        uniswapKey: env().UNISWAP_API_KEY!,
        rpcUrl: cfg.baseRpc,
        slippagePct: cfg.tokenSlippagePct,
        quoteMaxAgeMs: cfg.quoteMaxAgeMs,
        dryRun,
      });
    },
    gasUsd: async (s) => {
      if (s.dryRun) return s.quote?.gasFeeUsd ?? null;
      const eth = (s.receipt?.gasEth ?? 0) + (s.approval.gasEth ?? 0);
      if (!eth) return 0;
      const p = await poolPriceUsd(cfg.baseRpc, DEFAULT_POOL).catch(() => null);
      return p ? Math.round(eth * p * 1e6) / 1e6 : null;
    },
    isStock: (t) => isTokenizedStock(t, cfg.stockTokens),
    stocksAllowed: true,
    stocks: async () => ({ tokens: cfg.stockTokens, note: cfg.stockTokens.length ? null : "TRADING_STOCK_TOKENS=none" }),
    venues: ["uniswap", "kyber"],
  };
}

/** ETH held by `owner` on Base. */
async function ethBalance(rpcUrl: string, owner: string): Promise<number> {
  const r = await fetch(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [owner, "latest"] }), signal: AbortSignal.timeout(15_000) });
  const j = (await r.json()) as { result?: string; error?: { message?: string } };
  if (!j.result) throw new Error(`eth_getBalance: ${j.error?.message ?? "no result"}`);
  return Number(BigInt(j.result)) / 1e18;
}

/* ── Solana ───────────────────────────────────────────────────────────────── */

export async function solRpc<T>(url: string, method: string, params: unknown[], f: typeof fetch = fetch): Promise<T> {
  const r = await f(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
  const j = (await r.json()) as { result?: T; error?: { message?: string } };
  // The RPC URL can carry a key (SOLANA_RPC_URL): never put it in an error.
  if (j.error) throw new Error(`solana ${method}: ${j.error.message ?? "rpc error"}`);
  return j.result as T;
}

/** Raw token amount held by `owner` for `mint` (SPL or Token-2022). */
export async function splBalance(rpcUrl: string, owner: string, mint: string, f?: typeof fetch): Promise<bigint> {
  const r = await solRpc<{ value: Array<{ account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }> }>(rpcUrl, "getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed" }], f);
  return (r?.value ?? []).reduce((a, x) => a + BigInt(x.account.data.parsed.info.tokenAmount.amount || "0"), 0n);
}

/** Token-2022 facts of a mint: the extensions, whether it is paused, the issuer's powers. */
export async function token2022(rpcUrl: string, mint: string, f?: typeof fetch): Promise<Token2022Read | null> {
  const r = await solRpc<any>(rpcUrl, "getAccountInfo", [mint, { encoding: "jsonParsed" }], f);
  const v = r?.value;
  if (!v) return null;
  const info = v.data?.parsed?.info ?? {};
  const ext: Array<{ extension: string; state?: any }> = info.extensions ?? [];
  const find = (n: string) => ext.find((e) => e.extension === n)?.state;
  return {
    program: v.data?.program ?? String(v.owner),
    extensions: ext.map((e) => e.extension),
    paused: find("pausableConfig") ? !!find("pausableConfig").paused : null,
    permanentDelegate: find("permanentDelegate")?.delegate ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    transferHookProgram: find("transferHook")?.programId ?? null,
    scaledUiMultiplier: find("scaledUiAmountConfig")?.multiplier ?? null,
  };
}

/** Backed's xStocks with a Solana mint (https://api.xstocks.fi/api/v2/public/assets), cached a day. */
let xstocksCache: { at: number; list: Array<{ symbol: string; mint: string; halted: boolean }> } | null = null;
export async function xstocksList(f: typeof fetch = fetch): Promise<Array<{ symbol: string; mint: string; halted: boolean }>> {
  if (xstocksCache && Date.now() - xstocksCache.at < 86_400_000) return xstocksCache.list;
  const list: Array<{ symbol: string; mint: string; halted: boolean }> = [];
  for (let page = 1; page <= 30; page++) {
    const r = await f(`https://api.xstocks.fi/api/v2/public/assets?page=${page}&pageSize=100`, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`xStocks list: HTTP ${r.status}`);
    const j = (await r.json()) as { nodes?: any[]; page?: { hasNextPage?: boolean } };
    for (const n of j.nodes ?? []) {
      const d = (n.deployments ?? []).find((x: any) => /solana/i.test(String(x.network)));
      if (d?.address) list.push({ symbol: String(n.symbol), mint: String(d.address), halted: !!n.isTradingHalted });
    }
    if (!j.page?.hasNextPage) break;
  }
  xstocksCache = { at: Date.now(), list };
  return list;
}

/** Jupiter Price API V3 for many mints (50 a call): price and liquidity. */
async function jupPrices(mints: string[], key: string | null, f: typeof fetch = fetch): Promise<Record<string, { usdPrice?: number; liquidity?: number }>> {
  const out: Record<string, { usdPrice?: number; liquidity?: number }> = {};
  for (let i = 0; i < mints.length; i += 50) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await f(`https://api.jup.ag/price/v3?ids=${mints.slice(i, i + 50).join(",")}`, { headers: key ? { "x-api-key": key } : {}, signal: AbortSignal.timeout(20_000) });
      if (r.status === 429) {
        await new Promise((z) => setTimeout(z, 4_000 * (attempt + 1)));
        continue;
      }
      if (r.ok) Object.assign(out, await r.json());
      break;
    }
    await new Promise((z) => setTimeout(z, key ? 1_050 : 2_100));
  }
  return out;
}

/** The liquid xStocks: Backed's list ∩ Jupiter liquidity ≥ the floor, largest first; cached a day. */
let liquidCache: { at: number; floor: number; list: Array<{ address: string; symbol: string }> } | null = null;
export async function liquidXstocks(floorUsd: number, top: number, key: string | null, f?: typeof fetch): Promise<Array<{ address: string; symbol: string }>> {
  if (!liquidCache || Date.now() - liquidCache.at > 86_400_000 || liquidCache.floor !== floorUsd) {
    const list = (await xstocksList(f)).filter((x) => !x.halted);
    const prices = await jupPrices(list.map((x) => x.mint), key, f);
    const liquid = list
      .map((x) => ({ address: x.mint, symbol: x.symbol, liq: prices[x.mint]?.liquidity ?? 0 }))
      .filter((x) => x.liq >= floorUsd)
      .sort((a, b) => b.liq - a.liq)
      .map(({ address, symbol }) => ({ address, symbol }));
    liquidCache = { at: Date.now(), floor: floorUsd, list: liquid };
  }
  return liquidCache.list.slice(0, top);
}

export function solanaOps(cfg: Settings): ChainOps {
  const s = cfg.solana;
  const key = () => env().JUPITER_API_KEY || null;
  const signerInfo = () => getCircleSolanaSignerFromEnv();
  const wallet = () => {
    const id = env().CIRCLE_SOLANA_WALLET_ID;
    const address = env().CIRCLE_SOLANA_WALLET_ADDRESS;
    return id && address ? { id, address } : null;
  };
  let solUsdCache: { at: number; v: number | null } | null = null;
  const solUsd = async () => {
    if (solUsdCache && Date.now() - solUsdCache.at < 60_000) return solUsdCache.v;
    const p = await jupPrices([WSOL], key()).catch(() => ({}) as Record<string, { usdPrice?: number }>);
    solUsdCache = { at: Date.now(), v: p[WSOL]?.usdPrice ?? null };
    return solUsdCache.v;
  };
  const stockSet = () => new Set((liquidCache?.list ?? []).map((x) => x.address).concat((xstocksCache?.list ?? []).map((x) => x.mint)));
  const ops: ChainOps = {
    id: "solana",
    network: "solana",
    label: "Solana",
    usdc: SOL_USDC,
    quotes: new Set([SOL_USDC, WSOL]),
    norm: (a) => a,
    prefix: "trading:sol",
    explorerTx: (tx) => `https://solscan.io/tx/${tx}`,
    reserveUsdc: s.reserveUsdc,
    reserveNative: { symbol: "SOL", amount: s.reserveSol },
    wallet,
    usdcBalance: async () => {
      const w = wallet();
      if (!w) return null;
      return splBalance(s.rpc, w.address, SOL_USDC)
        .then((b) => Number(b) / 1e6)
        .catch(() => null);
    },
    nativeBalance: async () => {
      const w = wallet();
      if (!w) return null;
      return solRpc<{ value: number }>(s.rpc, "getBalance", [w.address])
        .then((r) => r.value / 1e9)
        .catch(() => null);
    },
    tokenBalance: async (mint) => {
      const w = wallet();
      return w ? splBalance(s.rpc, w.address, mint).catch(() => null) : null;
    },
    x402Client: (cap) => {
      const si = signerInfo();
      if (!si) return null;
      let callCap = PER_CALL_DATA_CAP_USD;
      const paying = buildSvmPayingClient({ signer: si.signer, allow: (price) => price <= callCap + 1e-9 && price <= cap + 1e-9, rpcUrl: env().SOLANA_RPC_URL || undefined });
      return {
        fetch: paying.fetch,
        lastPaymentHeader: paying.lastPaymentHeader,
        takeChallenge: () => undefined,
        walletAddress: si.address,
        solanaAddress: si.address,
        networks: [SOLANA_MAINNET],
        setCallCap: (usd: number) => {
          callCap = Math.min(usd, maxTrustedPerCallUsd(PER_CALL_DATA_CAP_USD));
        },
      };
    },
    // Pay on Solana: buyTarget prefers the target's network when the 402 offers it.
    dataTarget: (t) => ({ ...t, network: SOLANA_MAINNET }),
    sellability: (token, testUsd) => jupRoundTrip(token, { testUsd: testUsd ?? cfg.filters.sellTestUsd, maxLossPct: s.maxRoundTripLossPct, slippagePct: s.slippagePct, key: key() }),
    quoteBack: async (token, amount) => {
      try {
        const o = await jup.order({ inputMint: token, outputMint: SOL_USDC, amount }, key());
        return { valueUsd: Number(o.outAmount) / 1e6, venue: "jupiter", error: null };
      } catch (e) {
        return { valueUsd: null, venue: null, error: String(e instanceof Error ? e.message : e).slice(0, 200) };
      }
    },
    swap: async (plan, _venue, dryRun) => {
      const w = wallet();
      const si = signerInfo();
      if (!w || !si) return "Circle Solana wallet not configured (CIRCLE_SOLANA_WALLET_ID / _ADDRESS)";
      return jup.executeJupiterSwap(plan, {
        wallet: w.address,
        signer: si.signer,
        key: key(),
        slippagePct: s.slippagePct,
        dryRun,
        solUsd,
        txFee: async (sig) => {
          const t = await solRpc<any>(s.rpc, "getTransaction", [sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
          return t ? { feeLamports: Number(t.meta?.fee ?? 0), slot: Number(t.slot ?? 0) } : null;
        },
      });
    },
    gasUsd: async (r) => {
      if (r.dryRun) return r.quote?.gasFeeUsd ?? null;
      const sol = r.receipt?.gasEth ?? 0;
      if (!sol) return 0;
      const p = await solUsd();
      return p ? Math.round(sol * p * 1e6) / 1e6 : null;
    },
    isStock: (t) => stockSet().has(t.address) || /xstock/i.test(t.coingeckoId ?? "") || /xStock$/i.test(t.name ?? ""),
    stocksAllowed: s.stocks,
    // The xStocks list is loaded even while xStocks are off, so one reaching the trending list is recognised.
    prepare: async () => {
      await xstocksList().catch(() => undefined);
    },
    stocks: async () => {
      if (!s.stocks) return { tokens: [], note: "xStocks off (TRADING_SOL_STOCKS is not true): eligibility of a Japanese company not confirmed" };
      const tokens = await liquidXstocks(cfg.filters.minReserveUsd, s.stockTop, key());
      return { tokens, note: tokens.length ? null : "no xStock with enough Jupiter liquidity" };
    },
    tokenFacts: (mint) => token2022(s.rpc, mint).catch(() => null),
    venues: ["jupiter"],
  };
  return ops;
}

/** The round trip on Jupiter: buy $testUsd with USDC, sell what it buys; quotes only. */
export async function jupRoundTrip(
  token: TokenRef,
  o: { testUsd: number; maxLossPct: number; slippagePct: number; key: string | null; fetchImpl?: typeof fetch }
): Promise<Sellability> {
  const r: Sellability = {
    token: token.address, symbol: token.symbol, ok: false, venue: "jupiter", testUsd: o.testUsd, tokenOut: null, usdcBack: null, lossPct: null,
    routing: { buy: null, sell: null }, route: { buy: null, sell: null }, transferFeeBps: null, reason: "", tried: [],
  };
  const bps = Math.round(o.slippagePct * 100);
  let buy: jup.JupOrder;
  try {
    buy = await jup.order({ inputMint: SOL_USDC, outputMint: token.address, amount: toUnits(o.testUsd, 6).toString(), slippageBps: bps }, o.key, o.fetchImpl);
  } catch (e) {
    r.reason = `no buy quote: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`;
    return r;
  }
  r.routing.buy = `JUPITER ${buy.router ?? ""}`.trim();
  r.route.buy = jup.routeLabels(buy);
  r.tokenOut = buy.outAmount;
  let sell: jup.JupOrder;
  try {
    sell = await jup.order({ inputMint: token.address, outputMint: SOL_USDC, amount: buy.outAmount, slippageBps: bps }, o.key, o.fetchImpl);
  } catch (e) {
    r.reason = `no sell quote: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`;
    return r;
  }
  r.routing.sell = `JUPITER ${sell.router ?? ""}`.trim();
  r.route.sell = jup.routeLabels(sell);
  r.usdcBack = Number(sell.outAmount) / 1e6;
  r.lossPct = Math.round((1 - r.usdcBack / o.testUsd) * 10_000) / 100;
  if (r.lossPct > o.maxLossPct) {
    r.reason = `round trip loses ${r.lossPct}% (limit ${o.maxLossPct}%)`;
    return r;
  }
  r.ok = true;
  r.reason = `round trip loses ${r.lossPct}% on jupiter`;
  return r;
}

export function chainOps(id: ChainId, cfg: Settings): ChainOps {
  return id === "solana" ? solanaOps(cfg) : baseOps(cfg);
}

export { STOCK_TOKENS };
