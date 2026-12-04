# edge — event-driven research and swap (Cloudflare Agents)

AA's second way of working, next to the 06:00 run on Railway:

1. A large swap happens in a watched Uniswap pool on Base.
2. An Alchemy webhook wakes the agent (a Durable Object on Cloudflare Agents, one instance named `main`).
3. It buys market data over x402 and judges what came back.
4. Claude reads the trigger and the bought data and decides; the agent swaps USDC ⇄ WETH on Uniswap within caps the code enforces.

There is no daily schedule. The agent's own `schedule()` is used only to look at a swap again an hour later and mark it to the pool price.

## What it reuses from AA (`../src`)

| Step | Shared code |
|---|---|
| Choosing data sellers | `spbuy/select.ts` `selectTargets`: Seller Probe's "as described" verdicts (criteria v2 aware), ≤ $0.01, listed on x402 Endpoint, not ours |
| Buying one endpoint | `spbuy/buy.ts` `buyTarget`: unpaid 402 → pay once → settlement (header or on-chain search) → Seller Probe's five checks |
| Paying | `probe/evm-client.ts` (ExactEvmScheme, EIP-3009) with `circle/evm-signer.ts`, from AA's existing Base wallet `0xAE7C…feC8` |
| Entity Secret | `circle/web-ciphertext.ts` (WebCrypto RSA-OAEP/SHA-256, fresh per request) |
| Records | `store/upstash-rest.ts`: appended to the same Upstash that aa.x402jp.com reads (`event_runs`, `event_reviews`) |

## Flow of one trigger

- **Event.** A Uniswap v3 `Swap` log in a watched pool (Alchemy Custom Webhook, GraphQL), or the USDC leg of an Address Activity webhook.
  - The signature is checked: `X-Alchemy-Signature` = HMAC-SHA256 hex of the raw body.
  - It is dropped when it is below `MIN_EVENT_USD`, inside `COOLDOWN_MIN` of the last wake, or already seen.
- **Research.** Seller Probe's routes for CoinGecko pool search, CoinGecko token, x402engine price, Agent402 perp funding and Exa/Otto news, as many as are "as described" today.
  - Each request is pointed at WETH on Base. The changed inputs are recorded, so the content check looks for them in the answer.
  - Spending is capped by `DATA_BUDGET_PER_TRIGGER_USD` and `DATA_BUDGET_DAILY_USD`.
- **Decision.** Claude (`LLM_MODEL`, default `claude-opus-5-5`, effort `LLM_EFFORT`) gets the trigger (pool, size, side), the limits, the wallet balances and every response body bought, unedited.
  - It returns JSON checked against a schema: `action` (buy / sell / hold), `amount_usd`, `reason`, `used_data`, `unused_data` with a reason for each.
  - Server-side fallback (`fallbacks: "default"`) answers on another model if Claude declines; the model that served is recorded.
  - No call is made when nothing was bought, when any data failed its checks, or when no WETH price is in the data: the run holds.
  - Each run records the call: model requested and served, effort, stop reason, the output, token usage, and the input's size and SHA-256. The full input is kept in the agent's SQLite (`GET /admin/runs/:id/llm`).
  - For each data key, how many decisions in a row did not use it is kept (`dataUnused` in `/status`, `unusedStreak` per run).
- **Swap.** Uniswap Trading API, classic routing only (`protocols: V2,V3,V4`).
  - The steps are: `check_approval` → approval via Circle if needed → `/quote` → Permit2 signature (Circle sign typed data) → `/swap` (with simulation) → `swap.data` as `callData` and `swap.value` as `amount` in a Circle contract execution.
  - It is confirmed both by Circle's state and by the Base receipt.
- **Caps.**
  - `SWAP_MAX_USD` per swap and `SWAP_DAILY_MAX_USD` per JST day. A proposal over either is not sent, never cut down to fit; the record keeps the proposal and the reason.
  - `SLIPPAGE_PCT`, which is also the price-impact limit.
  - `QUOTE_MAX_AGE_SEC` (the quote is fetched again when older).
  - Nothing below $0.50.
- **Dry run** (`DRY_RUN` ≠ `"false"`, the default). Everything above runs except sending: data is bought, the quote fetched, Permit2 signed and `/swap` built. Then it stops.

## Autonomous Trading P&L (aa.x402jp.com)

The two wallets are counted as one P&L: the x402 wallet (`0xAE7C…`) that pays for the data, and the swap wallet that trades. The server computes it in `src/store/event-ledger.ts` from the records, using the live pool price.

```
net = trade P&L (realized + unrealized) − x402 data − gas − Claude
```

- **x402 data:** what each trigger paid for its research. The 06:00 purchases from the same wallet are not trading costs and are not counted.
- **gas:** the approval and swap transactions, in ETH at the price of the run.
- **Claude:** tokens × the list price of the model that answered.
- **trade P&L:** average cost. It is realized on sells and unrealized on the WETH held, at the pool price now. WETH sold that this side never bought is valued at the run's market price.
- **Live and dry run are kept apart.** Each side's net uses its own costs. Dry runs fill on paper from the quote, with paper gas from the quote's estimate, but their data and Claude costs are real.
- The card shows the live net first. Until a swap has been sent live, it shows the dry-run net, labelled as such, together with both wallets' holdings.

## Endpoints

| Method | Path | |
|---|---|---|
| POST | `/webhooks/alchemy` | Alchemy webhook |
| POST | `/trigger` | Manual test, `Authorization: Bearer $TRIGGER_TOKEN`. Body: `{ "usd": 250000, "direction": 1, "dryRun": true, "force": { "side": "buy", "usd": 1 } }`. A request can force a dry run but never a live one. |
| GET | `/status` | Settings, today's counters, recent runs (no secrets) |
| GET | `/admin/wallets` | Circle `accountType` of the x402 and swap wallets (Bearer) |
| GET | `/admin/runs/:id/llm` | Claude's full input and output for one run (Bearer) |
| POST | `/admin/create-swap-wallet` | Creates the swap wallet once: an EOA on Base in the x402 wallet's set (Bearer) |
| GET | `/admin/graphql-query` | The Custom Webhook query for the watched pools |

## Setup

```sh
cd edge
npm ci
npx wrangler login                    # or CLOUDFLARE_API_TOKEN=... in the environment
npx wrangler secret put CIRCLE_API_KEY
npx wrangler secret put CIRCLE_ENTITY_SECRET
npx wrangler secret put UNISWAP_API_KEY
npx wrangler secret put ALCHEMY_SIGNING_KEY
npx wrangler secret put TRIGGER_TOKEN        # any long random string
npx wrangler secret put UPSTASH_REDIS_REST_URL
npx wrangler secret put UPSTASH_REDIS_REST_TOKEN
npx wrangler secret put ANTHROPIC_API_KEY
# vars in wrangler.jsonc: X402_WALLET_ID (= Railway's CIRCLE_EVM_WALLET_ID)
npx wrangler deploy
curl -X POST -H "Authorization: Bearer $TRIGGER_TOKEN" https://aa-edge.<account>.workers.dev/admin/create-swap-wallet
```

The Alchemy webhook is a Custom Webhook on `BASE_MAINNET`. Its URL is `https://aa-edge.<account>.workers.dev/webhooks/alchemy`, and its query is the one from `GET /admin/graphql-query`.

## Tests

```sh
cd edge && npm test          # webhook, research requests, decision (fake Claude), swap step against mocks
npx tsc --noEmit -p .        # Worker typecheck
npx wrangler dev             # local run; POST /trigger with TRIGGER_TOKEN from .dev.vars
```
