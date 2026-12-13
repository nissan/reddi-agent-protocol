# Buying a Budget with a phone QR (#1375, #1489)

Status: devnet only, off by default. The security review of 13 December 2026 found mainnet NO-GO because the page that showed the QR received the agent key. Nissan chose (13 December 2026) that the paying wallet claims the key instead; that is built here. Mainnet waits for a re-review and Nissan's go.

## What the person sees

On `/budget`, after picking the token, amount, providers and open period, "Pay with your phone instead" shows a Solana Pay QR. The person scans it with a phone wallet (Phantom, Solflare) set to devnet and approves one transaction. The desktop page then shows a second QR: the claim page, `/budget/claim?b=<budget>`, to open in the wallet app's own browser. There the person connects the same wallet, gives an alert email and signs one message. The agent's key is made in that browser and shown there once. The same key works for the agent on every device it runs on.

## How consent works without a signed message

A Solana Pay transaction request can only ask for a transaction. So the payer's agreement to the Budget's terms rides in its address:

- `budgetQrCommitmentMessage` (v2) holds the lines of `relayAuthorizationMessage` that describe the Budget (network, payer, providers, per-provider maximum, site, program, token, total, windows, judge, waive flag) and the QR's ticket id, but not the alert contact, the agent key hash or the issue time.
- The Budget's 16-byte nonce is the first 16 bytes of its SHA-256; the address is `["budget", payer, nonce]` under RAP's program. Only the payer can sign `open_budget`, so a Budget there proves the payer agreed to those terms.
- The record is stored with `authorization.kind = "qr-unclaimed"`, no contact and no key: `recordAuthorizationProblem` refuses it and `activateSpender` will not switch it on.
- The claim (`claimQrSpender`): the paying wallet signs the ordinary `relayAuthorizationMessage`, now naming its own alert email and the hash of a key made on its device. The server checks the record still matches the address, the signature is the payer's and the Budget is open on chain, then stores the signature. The record is an ordinary signed record from then on, still held to its address through `qrTicket`.
- A key not claimed within the hour can never be spent; the payer closes the Budget for a full refund.

## Flow and routes

| Step | Route | What happens |
| --- | --- | --- |
| 1 | `POST /api/budget/v1/qr/prepare` | Checks the terms; answers an AES-GCM sealed ticket (bound to network and program) and the `solana:` link. No key, no email. Nothing stored. |
| 2 | `GET/POST /api/budget/v1/qr/pay?t=` | Solana Pay transaction request. The ticket is checked before any durable limit; limits (`qr_pay`) are per client, per ticket and global, never per the wallet named in the body. The first wallet claims the ticket (durable counter in a window that holds the QR's whole life, fails closed). Stores the unclaimed record and answers the open with the ticket's reference key (read-only, after the program's accounts) and a display-only memo pointing at the claim page. |
| 3 | `POST /api/budget/v1/qr/status` | The desktop page polls; answers only when a Budget exists on chain at the address rebuilt from a candidate fee payer. The page then shows the claim link. |
| 4 | `GET /api/budget/v1/qr/claim?b=`, `POST /qr/claim/message`, `POST /qr/claim` | The claim page reads the terms, gets the text to sign, and sends the payer's signature. Then it polls `/activate`. Limits `qr_claim`: per client and per Budget. |

A QR lasts 8 minutes; the claim must follow within an hour of the QR being made.

## Switches

- `BUDGET_QR=on` on the devnet app. Ignored on a mainnet build.
- Needs `TRY_RELAY_SECRET` and the Supabase counter (`budget_rate_hit`) the Budget routes already use.
- Where the alert email must be confirmed (`BUDGET_REQUIRE_CONFIRMED_EMAIL=true`, and always on mainnet) the claim needs the wallet's email proof.

## Security review, 13 December 2026

The reports are kept privately. Verdict for mainnet: NO-GO.

Decided and built (#1489): the blocker was that whoever showed the QR held the agent key and chose the alert email. Now the paying wallet claims the key on RAP's own claim page and names the email there; the page that showed the QR never has either. A page that shows someone else's QR can at most make them pay for a Budget they then close.

Fixed in #1487:

- One wallet per QR used a counter window that could turn over inside a QR's life (about 1 in 5 QRs could be claimed twice). The claim's window now always holds the whole life.
- The page's lookup trusted any transaction naming the reference; it now requires the Budget to exist on chain at the rebuilt address.
- Rate limits were counted against an unchecked wallet before the ticket was checked; pending QR records filled the network's open-Budget ceiling. Both fixed (`qr_pay` limits; pending QR records hold no slot).
- The agent secret could be rebuilt from `TRY_RELAY_SECRET` and the ticket id; it is now random. Tickets are bound to network and program.
- QR records are held to derived ids on every network; a claim taken by the same wallet's concurrent request no longer reports another wallet.

Fixed after the claim (#1493): the page's lookup read the reference's newest 20 transactions, so 20 cheap transactions from strangers after the payer's open hid it from the page. It now lists up to 1,000 and reads them oldest first (the reference is secret until the payer's own transaction lands, so that one is first), trying at most 20 different fee payers. Left over: after a payer's failed attempt has made the reference public, 20 strangers' transactions landed before the retry still hide it from the page. The payer can still claim at `/budget/claim` from the wallet either way, since the page no longer holds the key.

Still to do before mainnet: a re-review of the claim; a dedicated per-network ticket secret instead of `TRY_RELAY_SECRET`; the email confirmation link flow on the claim page; route-level tests; re-check decimals and token program for any Token-2022 token.
