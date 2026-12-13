# @redditech/rap-mcp-bridge

Dry-run MCP bridge for RAP Assurance specialist discovery, synthetic quotes, receipt verification, and disclosure ledgers.

> Payments prove transfer; RAP Assurance proves paid work.

## First PR boundary

This package is **dry-run only**. It is not a payment tool, marketplace operator, custody path, hosted runtime, or production settlement surface.

Exposed tools:

- `reddi.discover_specialists`
- `reddi.request_quote`
- `reddi.verify_receipt`
- `reddi.export_disclosure_ledger`

Not exposed in the first PR:

- payment tools
- invoke tools
- file access
- arbitrary URL fetch
- private payload forwarding

## What this does not prove

- No payment settlement is proven.
- Synthetic quotes are not commercially binding.
- Specialist endpoints are not invoked.
- Devnet/mainnet settlement is not claimed.

## Claude / Cursor config

```json
{
  "mcpServers": {
    "reddi-rap": {
      "command": "node",
      "args": ["/absolute/path/to/packages/rap-mcp-bridge/dist/src/server.js"],
      "env": {
        "REDDI_RAP_BASE_URL": "http://localhost:3000",
        "REDDI_MCP_POLICY_MODE": "dry_run",
        "REDDI_MCP_HOST_FRAMEWORK": "claude"
      }
    }
  }
}
```

## Smoke test

```bash
npm --prefix packages/rap-mcp-bridge run smoke:stdio
```

This starts the built stdio MCP server with a temporary store, verifies the exact four-tool list, creates a synthetic quote, and verifies that dry-run receipt checking does not claim payment settlement.

## Backend URL policy

First PR accepts only local RAP backend URLs: `localhost`, `127.0.0.1`, or `::1` over HTTP(S). External hosts, link-local metadata IPs, `file:` URLs, and arbitrary remote URLs fail closed.

## Threat model

- A malicious MCP client may try to prompt-inject the bridge into spending. First PR has no payment/invoke tools.
- A malicious specialist endpoint may be returned by a backend. First PR does not fetch specialist URLs.
- A replayed quote id or idempotency key should return deterministic local quote state.
- Backend spoofing/localhost confusion is reduced by localhost-only backend URL validation and surfaced through backend URL output plus structured backend-reachable errors.
- Private payloads are rejected by schema; only summaries/hashes are used.

### Recovering interrupted devnet calls

Keep a single local store directory for a payment and its retries. Use the same idempotency key, quote, request, wallet and limits. A completed transfer is recorded before delivery. Retrying can repeat HTTP delivery, so the specialist may still need to recognise the original receipt. A paid request whose answer was lost is not a verified specialist completion.

The bridge writes a pending step before submitting a transfer. If it cannot establish the outcome, it stops with `payment_reconciliation_required`. Let in-flight calls finish. If the error persists, stop the bridge, preserve the store and reconcile the wallet history with the recorded steps before any further spending. Do not clear pending steps, switch directories or issue a fresh key to force a retry. Automatic reconciliation of uncertain transactions is outside this change.

Each snapshot uses a temporary file in the same directory and an atomic rename. A process killed during a write can leave an empty `store.json.lock` directory. Confirm all writers have stopped and preserve the last snapshot before removing a stale lock. Invalid history must be recovered from a known-good backup and reconciled before reuse. Avoid mixing bridge versions on a shared store.

For disclosure exports, supplying quote IDs alone selects only those quotes. Supplying receipt IDs alone selects only those receipts. Leaving both lists empty returns up to ten recent entries of each type.
