/**
 * Payments found on chain after the run had recorded them as "no transfer".
 *
 * The first live run (2026-11-16 06:00 JST) predates settle-search.ts. Five
 * sellers answered 200 without a settlement header; each transfer below was
 * found afterwards from the AA wallets (Base 0xae7c34…, Solana 7PVToV…) to the
 * seller's payTo, at the call's time and for the quoted amount. The stored run
 * is not rewritten: these are applied when runs are read, as Seller Probe does
 * with its paid_reconciled rows.
 *
 * 2026-11-17 → 11-28: three Base sellers (win.oneshotagent.com ×2,
 * api.agents-trust.com) answered 200 without a settlement header every day,
 * and the in-run search found nothing because mainnet.base.org refused
 * eth_getLogs and the window was 900 blocks (3 minutes at today's 0.2 s
 * blocks). Each of the 36 transfers was then found from the AA wallet to the
 * seller's payTo, for the quoted amount, within seconds of the call, one
 * candidate each. Later runs record what they signed and look again
 * themselves (run.ts reconcilePending); those land in the store, not here.
 */
import type { Reconciliation, SpBuyRecord, SpBuyRun } from "./run";
import { verdictOf } from "./run";

type Reconciled = Pick<Reconciliation, "date" | "url" | "tx" | "network" | "amountUsd">;

export const RECONCILED: Reconciled[] = [
  { date: "2026-11-16", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x84f0d3c5a00a2a370ddace754b4283be919e00849b69b8a53ec38986b2429fb2", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-16", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x4c47826f32627ad7252480e2b860b1a81c3efba9817727877029907fb114600e", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-16", url: "https://api.agents-trust.com/recommend", tx: "0x8e09a6f68ed0c3b9fe1cd836b11d6f41f6cb4fd6fc7b0231d0b5d3eb364bc6c3", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-16", url: "https://glim.sh/api/v1/web/fetch", tx: "4DoSKmguLSLFd4GmQDcUuGkNwm5zfoC32f4Zg2DMYEpvTAoXT77T64nDPF79Scc8BqNwMvX5W3rf7cSVMGojHq3n", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amountUsd: 0.002 },
  { date: "2026-11-16", url: "https://glim.sh/api/v1/twitter/search", tx: "2um1SmEFoqYJMnFyj7tLmiq9vE47GYJ2THV3TMiSQLVGEGcdPHvSL3Tt9rTnvYdgHkYx3BUvSzKHwDQyDMy9hXh7", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amountUsd: 0.005 },
  { date: "2026-11-17", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x14277553aa8d182ae166a979649435681bb8eb49e6e6544be208994e12fdf73d", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-17", url: "https://api.agents-trust.com/recommend", tx: "0x4e185d29f4683a116f368dc4c9fa67ece6a366d984622623ef4c871518134989", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-17", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x8af078b97608b0203a4f684cb8a2ac48333523a2f312d845066031503ad17bcc", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-18", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0xfd9b1a86de74c11f370c0819efeedaba0532946bc72f9d73a90c891e19942132", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-18", url: "https://api.agents-trust.com/recommend", tx: "0xc94ac29699572a71e6d10d206512d4f63b037023f15fec0f4f5fb267a50e3e51", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-18", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0xa43232cbdb021b9bb3107aee51a3640d86bbdff0778e4bf27dce874312ae2f17", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-19", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0xf8e90fbe445a0a5d63ea4c7bdf912efb0238559537630c0771e6b66fc12e1f67", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-19", url: "https://api.agents-trust.com/recommend", tx: "0x436b36c036251a4b4b3d33425a830b187671dcb1c908d45cea33538e75f6de94", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-19", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x25ba5368f2aa555895631fa9a06d88a456614682c18646d31acaef1e408a1dc8", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-20", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0xf892f085d3f4e2fcc5a958db22456ee0d26fc463d1d1c5b21b6015c14ff660a6", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-20", url: "https://api.agents-trust.com/recommend", tx: "0x4240edd3173325167f559cf41b40cb5f0aa7afbc4a49450d4fcdb0ae05542508", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-20", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0xeea2fd6a0d040e5b6466704e44efc370371204c3c65220b60786739ceb023765", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-21", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x4a7a798d2d6498818d86a0429dfcde3246bb6bbb6a4424e10e3c6fb78923ae18", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-21", url: "https://api.agents-trust.com/recommend", tx: "0xd749eb7ba4a6ee1d614beb67316f8a85fbc3552d130f68e84e9ea282355576e5", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-21", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x4dd220e8054f0bdaf8e4ce7dc0e018148fe7b0fc1b300bc370aa35253aaa4b2c", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-22", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x09a48dc67e7a9f4b46c12f105d83df5812a4d4240a1fc10dcebeb8048aa6811f", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-22", url: "https://api.agents-trust.com/recommend", tx: "0xba5f00e2ec03b5c3b9e30aff126f785c188f3119e99b31177fb1f34684156f07", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-22", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x7fb864f48d13bcc5f556d3cee5e5c9f8b003d375f10ea4027f4c5e225d326a80", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-23", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0xf9dd943d2f955d99771cc379388279c7890fb882fd0b8d382df8a9b1d6571c02", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-23", url: "https://api.agents-trust.com/recommend", tx: "0xd788715742f48ad5c0863471b99e5ef42ab524999db3e526b95f27dda60fb079", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-23", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x50c89cff5881745f06a614d7a243ce1252c1bb86590e877b1f844a181a61361e", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-24", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x2861e8ee53b3c1e48a8257d1deb3bd89cd1473aedef5c16ab8030feedea446ed", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-24", url: "https://api.agents-trust.com/recommend", tx: "0xad0d8872d086d562e6cb0a35ce3b89ae44a5677038ca5064a39227b0d8ba211f", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-24", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x53b5a57927d03a4c2ecd03804404007a8d7f0488edf440c4dbac458ddacf9bd8", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-25", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x46c6cc8274e77174f12a2eee50a79f207a1a338d87fd251e490c19f27af77412", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-25", url: "https://api.agents-trust.com/recommend", tx: "0x1b3e9cefb23f6a47acb1a7fbac1ae9ebecb69e15e0854be79b82a25bc6399126", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-25", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x04dc9c5e751cec1cc14188002eca1e25f668f290f13bb84cda8710e6a5e88ddd", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-26", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x452fcc021d75354c261fa9e12271d6fc0899ca33c1a1693b20d883e236585e35", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-26", url: "https://api.agents-trust.com/recommend", tx: "0x9adee7c7f9b31ce7cf0d6b93dabfa98dea827d5f3b373b4f8c5061a590953e03", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-26", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0xffbfb1ffe84b299766e094dc6f0dd8c1bc444e99ef33061df0baf1f69b750cec", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-27", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x1e1efccf38e84e175afecc410f60f859f35342763f639a2ac21d1c094cfee948", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-27", url: "https://api.agents-trust.com/recommend", tx: "0x129677e533fec468aade74a406a2980b53c8704db9576978f2a45ee55f70411f", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-27", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0x1e3412306949c03ce05dfa54a12f55bf616e353500c2391c8c353fb366dc0901", network: "eip155:8453", amountUsd: 0.002 },
  { date: "2026-11-28", url: "https://win.oneshotagent.com/v1/tools/search", tx: "0x2ea783f560280ad7cadd673777c307d33329ba53fb3d189543dc246a8219ca7b", network: "eip155:8453", amountUsd: 0.001 },
  { date: "2026-11-28", url: "https://api.agents-trust.com/recommend", tx: "0x1b83a46677525c8aaec50550768ebc2b19fc02d1f7e62fac087807b2493c1f83", network: "eip155:8453", amountUsd: 0.01 },
  { date: "2026-11-28", url: "https://win.oneshotagent.com/v1/tools/web-read", tx: "0xb06cdc49398d6fa81e5c3d6f92c3bed46b9ffc5c064543180487598ee49230bb", network: "eip155:8453", amountUsd: 0.002 },
];

const urlKey = (u: string) => {
  try {
    const x = new URL(u);
    return x.origin + x.pathname;
  } catch {
    return u;
  }
};

/** A run with the reconciled transfers laid over its records. */
export function applyReconciled(run: SpBuyRun, list: Reconciled[] = RECONCILED): SpBuyRun {
  const mine = list.filter((r) => r.date === run.date);
  if (!mine.length) return run;
  let added = 0;
  const records = run.records.map((rec): SpBuyRecord => {
    if (rec.tx) return rec;
    const hit = mine.find((m) => urlKey(m.url) === urlKey(rec.url));
    if (!hit) return rec;
    added += hit.amountUsd;
    const v = verdictOf({ status: rec.http_status ?? 0, tx: hit.tx, bodyLength: rec.response_bytes ?? 0, checks: rec.checks });
    return {
      ...rec,
      tx: hit.tx,
      tx_source: "onchain_search",
      network: hit.network,
      amount_usd: hit.amountUsd,
      verdict: v.verdict,
      verdict_reason: `${v.reason} (settlement header missing; transfer found on chain afterwards)`,
      disagrees: v.verdict !== "as_described",
    };
  });
  return { ...run, records, spentUsd: run.spentUsd + added };
}
