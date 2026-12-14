# RAP first-party providers

One Vercel project serving RAP's own providers (#832) through `@redditech/provider-kit`:

| Path | Provider | Config |
| --- | --- | --- |
| `/humaniser` | RAP Humaniser | `deploy/first-party-providers/humaniser.<network>.provider.json` |
| `/writing-style` | RAP Writing Style | `deploy/first-party-providers/writing-style.<network>.provider.json` |
| `/script-writer` | RAP Script Writer | `deploy/first-party-providers/script-writer.<network>.provider.json` |
| `/humaniser-audd`, `/writing-style-audd`, `/script-writer-audd` | The same three, priced in AUDD (mainnet only: devnet has no AUDD) | `deploy/first-party-providers/<name>-audd.mainnet.provider.json` |
| `/humaniser-sol`, `/writing-style-sol`, `/script-writer-sol` | The same three, priced in SOL and paid from SOL Budgets only (mainnet only) | `deploy/first-party-providers/<name>-sol.mainnet.provider.json` |
| `/code-review` | RAP Code Review (from the reddiagent-lab Oli brief) | `deploy/first-party-providers/code-review.<network>.provider.json` |
| `/build-plan` | RAP Build Plan (from the reddiagent-lab Firefly brief) | `deploy/first-party-providers/build-plan.<network>.provider.json` |
| `/research` | RAP Research (from the reddiagent-lab Archie brief; web search on mainnet) | `deploy/first-party-providers/research.<network>.provider.json` |
| `/cost-estimate` | RAP Cost Estimate (from the reddiagent-lab Becky brief; web search on mainnet) | `deploy/first-party-providers/cost-estimate.<network>.provider.json` |
| `/token-due-diligence` | RAP Token Due Diligence: one Solana mint in, a checked and cited brief out (devnet only for now) | `deploy/first-party-providers/token-due-diligence.devnet.provider.json`, `lib/token-dd/` |
| `/token-market`, `/token-liquidity`, `/token-safety`, `/brief-composer` | The four specialist roles of that brief, for a buyer that brings its own evidence pack (devnet only for now) | `deploy/first-party-providers/<name>.devnet.provider.json` |

The AUDD prices are the USDC prices at about 1.55 AUDD to the US dollar (30 November 2026), rounded. Each AUDD provider has its own wallet and key (`HUMANISER_AUDD_WALLET`, `HUMANISER_AUDD_KEYPAIR` and so on), so it registers as its own listing priced in AUDD and the judge can hold its receipts to that price; it uses the prompt of the provider it prices (`HUMANISER_PROMPT`). It has its own capacity limits, apart from the USDC provider's. On devnet these paths answer 503. The launch Budget bonus is for USDC Budgets only. The SOL providers work the same way (`HUMANISER_SOL_WALLET` and so on), at about 72 US dollars to 1 SOL (1 December 2026), rounded; a SOL provider takes no per-call lock and no session, only slices of Budgets locked in SOL, and is paid to its wallet.

## Token due diligence (ported from Reddi-REDD)

These five came from the Reddi-REDD hackathon entry (github.com/nissan/reddi-redd), with its paid market-data key removed. `/token-due-diligence` takes one Solana mint address (as text, or `{"mint": "<address>", "format": "json"}` for a structured answer) and:

1. reads the evidence from free, keyless sources: Jupiter Price API v3 and Tokens API v2, DexScreener's pools for the token, and the mint account, supply and largest token accounts over Solana mainnet RPC (`lib/token-dd/sources.ts`, `packs.ts`). A figure a source did not give is reported as not available with the reason, never guessed. The holder scan is tried up to three times, because an RPC can refuse it for a very large token; Jupiter's own top-holders figure is reported beside it as a separate observation. A pool whose price for the token is more than twice or less than half Jupiter's price is set aside from every pool figure (volume, reserves, market cap, pool list) and counted as `pools_set_aside`, because anyone can open a pool at any price and report any reserve;
2. asks the model once per role (market, liquidity, safety), each seeing only its own evidence pack, then once more to compose a summary;
3. withholds every sentence whose numbers do not match the value, unit and mint of the observation it cites (`lib/token-dd/claims.ts`), and lists the evidence behind the rest.

One call bills the tokens of its four model calls together. A request with no mint, an address that is not a token mint, or a moment when no source or model answers is refused and charges nothing. The evidence is always read from Solana mainnet, whichever network the provider is paid on. On devnet a call must allow at least 24,000 output tokens (`max_tokens`, or leave it out), because the free model reasons before it writes; a smaller ask is refused and charges nothing, and a role whose answer still stops at its limit says so in its section. The four role listings take the same packs directly: `{role, asset, observations}` for the three analysts and `{asset, plan, sections}` for the composer.

Costs: the data sources are free. On devnet every one of these listings must name a free model (an id ending in `:free`), or it refuses to start, so devnet never spends on a model. They have no mainnet config yet: a mainnet listing is added once the model's rate is read and priced at cost x 1.30, and the same applies to any paid data source added later.

Settings: `TOKEN_MARKET_PROMPT`, `TOKEN_LIQUIDITY_PROMPT`, `TOKEN_SAFETY_PROMPT` and `BRIEF_COMPOSER_PROMPT` serve both the four role listings and the due-diligence listing, which has no prompt of its own; each listing has its own `<NAME>_WALLET` and `<NAME>_KEYPAIR`. `TOKEN_DD_RPC_URL` (Sensitive: it carries the RPC key) is the Solana mainnet RPC for the evidence; without it the public RPC is used, which rate-limits the holder scan. `JUPITER_API_KEY` is optional and only raises Jupiter's keyless rate limit. The buyer's quote bounds input at one token per byte of the four prompts plus the request; evidence beyond that bound is not billed.

Each path is a full provider: `/<name>/v1/chat/completions`, `/<name>/.well-known/reddi-agent.json`, its ADL and so on. Every instance shares one Postgres database (the `provider_kit` schema), so a lock pays for one call however many instances are running. Vercel Cron calls `/api/sweep` every minute to look again at settles whose outcome was not known.

## Settings

`.env.example` lists every variable. Mark each secret as Sensitive in Vercel.

- `PROVIDERS_NETWORK`: `devnet` (default) or `mainnet`.
- `PROVIDERS_PUBLIC_ORIGIN`: the https origin the project is served at.
- `PROVIDER_KIT_DATABASE_URL`: the Supabase transaction pooler connection string for the `provider_kit_app` role, so many instances share a few connections. Never the `postgres` owner: that role bypasses row level security on every table.
- `CRON_SECRET`: Vercel sends it to `/api/sweep`; any other caller is refused.
- Per provider: `<NAME>_WALLET`, `<NAME>_KEYPAIR` (a JSON array of 64 numbers) and `<NAME>_PROMPT` (the private instructions). The AUDD and SOL providers need only their wallet and key.
- The model keys named in the configs, and `SOLANA_RPC_URL` on mainnet.

A provider missing any of these answers 503 and charges nothing; the log line `provider_not_configured` names the missing setting, never a value.

Alert email (optional, recommended on mainnet): with `PROVIDER_ALERT_RESEND_API_KEY` (Sensitive), `PROVIDER_ALERT_EMAIL_TO` (one address) and `PROVIDER_ALERT_EMAIL_FROM` (a sender on a domain verified in Resend) all set, every log event marked `alert: true` (a failed sweep, a settle whose outcome is unknown, a lost paid answer, a provider not set up) is also emailed, sent after the response. Each instance sends at most one email per event name every 15 minutes and counts the ones it held back. With only some of the three set, it logs `alert_email_not_configured` with the missing names and sends nothing; a refused send logs `alert_email_failed` with the status only. See `lib/alerts.ts`.

## Launch Budget bonus

For 30 days after mainnet launch, a USDC Budget earns a bonus of 50% of what it locks, spent only with these providers (`lib/launch-bonus.ts`). The bonus is a discount on their own price, recorded in `provider_kit.launch_bonus_*` (migration `20261124200000_provider_kit_launch_bonus.sql`): no funds move and RAP holds nothing. On each call it covers one third of the cost and the Budget pays the rest; the receipt states it as a signed `bonus` block.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LAUNCH_BONUS_STARTS_AT` | unset (offer off) | ISO 8601 UTC time the offer starts: the actual mainnet launch |
| `LAUNCH_BONUS_DAYS` | 30 | Budgets opened in this many days earn |
| `LAUNCH_BONUS_MATCH_BPS` | 5000 | Bonus as basis points of the Budget (5000 = 50%) |
| `LAUNCH_BONUS_WALLET_CAP_USDC` | 10 | Most bonus one payer earns across its Budgets |
| `LAUNCH_BONUS_POOL_CAP_USDC` | 1000 | Most bonus granted and not lapsed, for the whole offer |
| `LAUNCH_BONUS_MIN_BUDGET_USDC` | 1 | Smallest Budget that earns |
| `LAUNCH_BONUS_EXCLUDED_PAYERS` | none | Extra payer addresses that never earn (the treasury and the provider wallets never do) |

A malformed setting turns the offer off (the caller logs its message); it never falls back to a guessed value. `launchBonusHooks` gives the provider kit its three Budget hooks (PR #1114): `budgetCallPricing` per call, `budgetCallPricingVoided` when a priced call is refused (its bonus goes back), and `onBudgetDone` after the Budget closes (unspent bonus lapses). Grants are keyed by Budget address and created_slot, so a new Budget at a reused address gets its own.

## Database setup (owner, once)

1. Apply `supabase/migrations/20261123120000_provider_kit_state.sql`. It creates `provider_kit_app` without a login: it can use the five `provider_kit` tables and nothing else.
2. In the Supabase SQL editor, give it a login with a new password from 1Password: `alter role provider_kit_app with login password '…';`. The password goes only into 1Password and the Vercel sensitive variable.
3. The pooler user name is `provider_kit_app.<project ref>`.

The `replay` table keeps every accepted lock key, and must keep a key for as long as its lock could be presented again. A retention rule (deleting keys older than the longest lock window) is not set up yet.

## Checks

```bash
npm run build:kit   # builds the kit from this repository, as Vercel does
npm ci
npm run build && npm run typecheck && npm test
```
