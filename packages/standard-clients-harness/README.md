# Standard clients harness

Drives a Reddi Agent Protocol (RAP) provider with **unmodified** standard payment clients and records
what happens. It is the measure for the standard payment rails work (epic #1426, this harness is
#1427): a later change that claims a standard client can now pay a RAP provider has to turn that
client's row to "Paid" here, with the provider's proof of payment.

This package is private and is not published. It changes no payment code.

Latest record: [RESULTS.md](RESULTS.md).

## What it runs

| Row | Client | Set up to pay with |
| --- | --- | --- |
| `x402-fetch-exact` | `@x402/fetch` + `@x402/svm` | x402 version 2, `exact` |
| `x402-fetch-upto` | `@x402/fetch` + `@x402/svm` | x402 version 2, `upto` |
| `x402-fetch-v1-exact` | `@x402/fetch` + `@x402/svm` | x402 version 1, `exact` |
| `pay-kit-x402` | `@solana/pay-kit` client | x402 |
| `pay-kit-mpp` | `@solana/pay-kit` client | MPP `charge` |
| `x402-fetch-rap-escrow` | `@x402/fetch` + RAP's escrow scheme (`@redditech/x402-solana/x402-v2`) | x402 version 2, `rap-escrow` (#1428) |
| `pay-cli` | the `pay` CLI | by hand, on a machine with the `pay` CLI |

Each client is set up the way its own documentation shows. Every row but `x402-fetch-rap-escrow` has
nothing from RAP registered; that row is the unmodified standard x402 client with RAP's escrow scheme
plugged in, the way any scheme is. Client versions are pinned exactly in `package.json`; the record
names the versions that ran.

## Offline run (CI)

```sh
# once: build what the harness loads from this repository
(cd ../x402-solana && npm ci && npm run build)
(cd ../agent-protocol && npm ci --omit=dev)
(cd ../provider-kit && npm ci && npx tsc -p tsconfig.json)

npm ci
npm test          # fails if results.json no longer matches what the clients do
npm run record    # rewrites results.json and RESULTS.md after a real change
```

The offline run serves the kit's own handler and mock model over local HTTP on top of the kit's test
chain. It needs no network, no RPC endpoint and no key that holds anything. Every request a client
makes through `fetch` is recorded, and any request that is not to the provider under test is refused.
For the RAP escrow row the buyer is a new keypair that holds nothing, and its "lock" only writes an
escrow account into that in-process test chain. The run fails unless the provider settled exactly once
for each paid row and never for any other.

A control test runs the same clients against a standard x402 version 2 and MPP server (the Solana
pay kit, as its README sets it up). There the clients read the offer and start to build a payment,
which shows that "Not understood" against a RAP provider is the provider's answer and not a blind
spot of the harness.

## Devnet run (by hand)

```sh
npm run devnet -- --url https://<a devnet RAP provider> --rpc <devnet RPC url> --keypair <payer.json>
# a provider served under a path: --url https://<host>/<name>
```

- Devnet only. The command reads the provider's `/.well-known/reddi-agent.json` and stops unless it
  says `solana-devnet`; it also refuses an RPC url that names mainnet.
- `--keypair` is a Solana CLI keypair file for a devnet test wallet. Without it the payer is a new,
  empty wallet, which is enough to see whether a client understands the provider's offer.
- With `--keypair`, the `x402-fetch-rap-escrow` row makes a real devnet payment from that wallet: it
  locks at most `--max-lock` base units (default 100000, 0.1 devnet USDC) for its one call, the
  provider settles the cost and the escrow returns the rest. The wallet needs a little devnet SOL and
  devnet USDC. The other rows cannot spend from it against a RAP provider: they are offered no scheme
  they know.
- `--only x402-fetch-exact,pay-kit-mpp` runs some rows.
- Nothing is written: the table is printed, to be pasted on the issue it is evidence for.

The `pay` CLI row is run by hand (the command is in the table) and its outcome is typed into
the `manual` section of `results.json`; `npm run record` keeps a hand-recorded row.

## Outcomes

- **Paid**: the provider answered the call and stated the payment in a settlement or receipt header
  (`PAYMENT-RESPONSE`, `Payment-Receipt` or RAP's signed receipt). On devnet, add the transaction
  signature from that header to the issue.
- **Payment sent, refused**: the client sent a payment in its own protocol and the provider refused it.
- **Offer understood, payment not sent**: the client read an offer and began to build a payment.
  In an offline run this is as far as a real payment can get.
- **Not understood**: the client found nothing it could pay in the provider's 402.
- **Answered, no proof of payment**: never counted as paid.

## Limits

- The recorder sees requests made through the global `fetch`. A client that opened its own socket
  would not be recorded or refused; none of the pinned clients does, and the offline run's RPC
  endpoint is a closed local port in any case.
- The record is for the pinned client versions. These packages change often: after raising a
  version, run `npm run record` and read the difference.
- The offline provider is the kit's handler with a mock model and a test chain. It shows what the
  provider says on the wire; only a devnet run shows a real payment.
