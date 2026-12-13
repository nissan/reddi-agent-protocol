# Buying a Budget with a phone QR (#1375)

Status: devnet only, off by default. The security review of 13 December 2026 (two independent reviewers plus the builder's own) found mainnet NO-GO until the design question below is settled; its bug findings are fixed here.

## What the person sees

On `/budget`, after picking the token, amount, providers and alert email, "Pay with your phone instead" shows a Solana Pay QR. The person scans it with a phone wallet (Phantom, Solflare) set to devnet and approves one transaction. The desktop page finds the open, switches the key on and shows the agent's `rap_budget_….<id>` key once. The same key works for the agent on every device it runs on.

## Why it differs from the connect-wallet path

The connect-wallet path asks the wallet to sign a message (`relayAuthorizationMessage`) and then the open transaction. A Solana Pay transaction request can only ask for a transaction. So the payer's consent rides in the Budget's address:

- `budgetCommitmentMessage` holds every line of `relayAuthorizationMessage` except the Budget address (network, payer, providers, per-provider maximum, alert contact, site, program, token, total, windows, judge, agent key hash, issued at).
- The Budget's 16-byte nonce is the first 16 bytes of its SHA-256, and the Budget's address is `["budget", payer, nonce]` under RAP's program.
- Only the payer can sign `open_budget`, so a Budget at that address proves the payer's wallet signed for those terms. A record with any term changed names an address where nothing was opened.

The record is stored with `authorization.kind = "commitment"` and no signature. `recordAuthorizationProblem` (run by the signer before every approval, call signature and incident close) rebuilds the message from the record, derives the address and requires it to equal the record's Budget, under RAP's own program, on devnet only.

## Flow and routes

| Step | Route | What happens |
| --- | --- | --- |
| 1 | `POST /api/budget/v1/qr/prepare` | Checks the terms; answers an AES-GCM sealed ticket (bound to the network and program), the `solana:` link and a random agent secret. The ticket holds only the secret's SHA-256, so neither the link nor `TRY_RELAY_SECRET` gives the key back. Nothing stored. |
| 2 | `GET/POST /api/budget/v1/qr/pay?t=` | Solana Pay transaction request. The wallet's account is the payer. The ticket is checked before any durable rate limit is counted, and the route's limits (`qr_pay`) are per client, per ticket and global, never per the wallet named in the body. The first wallet claims the ticket (durable counter in a window that holds the QR's whole life, fails closed); the same wallet asking again gets the same Budget; another wallet gets `qr_used`. Stores the pending record and answers the open with the ticket's reference key (read-only, after the program's accounts) and a display-only memo. |
| 3 | `POST /api/budget/v1/qr/status` | The page polls; finds the transactions by reference, oldest first, reads each fee payer, rebuilds the address from the ticket and answers only when a Budget exists there under RAP's program (anyone can land a transaction naming the reference). The page then calls `/activate` as usual. |

A QR lasts 8 minutes (under the 10-minute authorization age the record must meet).

## Switches

- `BUDGET_QR=on` on the devnet app. Ignored on a mainnet build.
- Needs `TRY_RELAY_SECRET` and the Supabase counter (`budget_rate_hit`) the Budget routes already use.
- Refused where the alert email must be confirmed (`BUDGET_REQUIRE_CONFIRMED_EMAIL=true`, and always on mainnet): that proof is per wallet, and the wallet is not known until the scan.

## Security review, 13 December 2026

The reports are kept privately. Verdict for mainnet: NO-GO.

Open, a design decision for the owner (blocks mainnet):

1. Whoever shows the QR holds the agent key and chooses the alert email. The payer's wallet shows RAP's real domain and the amount, and Phantom on Android did not show the memo. A page that shows a genuine RAP QR as payment for something else keeps the key and can spend the Budget on the providers it named, and the payer gets no alerts. Options: the paying wallet signs to claim the key; or judged, RAP-run providers only with a low cap and a confirmed alert email; or keep QR on devnet.
2. Where the alert email must be confirmed (always on mainnet) the QR path is refused, because that proof is per wallet. A replacement must confirm the email before the QR is shown, without letting the page choose it unchecked.

Fixed in this change:

- One wallet per QR used a counter window that could turn over inside a QR's life (about 1 in 5 QRs could be claimed twice). The claim's window now always holds the whole life.
- The page's lookup trusted any transaction naming the reference; it now requires the Budget to exist on chain at the rebuilt address.
- Rate limits were counted against an unchecked wallet before the ticket was checked; pending QR records filled the network's open-Budget ceiling. Both fixed (`qr_pay` limits; pending QR records hold no slot).
- The agent secret could be rebuilt from `TRY_RELAY_SECRET` and the ticket id; it is now random. Tickets are bound to network and program.
- QR records are held to derived ids on every network; a claim taken by the same wallet's concurrent request no longer reports another wallet.

Fixed after that change:

- The agent's key lived only in the page's memory until the open was found, so a reload while the phone approved lost it for good. The page now keeps the QR's ticket and key in the tab's session storage until the Budget is found, the QR ends unused or the person cancels; after a reload it shows the same QR and keeps looking. It looks for five minutes after the QR ends (it was two) and says so. Cancelling still discards the key.
- The lookup read the reference's newest 20 transactions, so 20 cheap transactions from strangers after the payer's open hid it for good. It now lists up to 1,000 and reads them oldest first (the reference is secret until the payer's own transaction lands, so that one is first), trying at most 20 different fee payers. Left over: after a payer's failed attempt has made the reference public, 20 strangers' transactions landed before the retry still hide it.

Still to do before mainnet besides the decision: a dedicated per-network ticket secret instead of `TRY_RELAY_SECRET`; route-level tests; re-check decimals and token program for any Token-2022 token.
