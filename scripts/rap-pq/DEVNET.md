# Read-only Solana devnet integration

Use Node 24.24.0 with the repository root dependencies installed. From the repository root run

```sh
node --test scripts/rap-pq/*.test.mjs
node scripts/rap-pq/devnet.mjs "$(mktemp -d)/audit.sqlite"
```

The command needs a new database path. Supply a finalized RAP devnet signature as the optional second argument if the default historical transaction ages out of RPC history. Only getGenesisHash and getTransaction are called. No wallet, faucet, fund movement, submission or programme deployment is involved.

The live run checked slot 538911325. It decoded the original Solana message with web3.js, verified the transaction signatures against the required signing keys, matched the transaction ID and checked for the provider kit's escrow programme among direct instructions. The RPC supplies slot, execution success and finality. This checks an invocation, not the economic meaning of an instruction.

The two local observers use new throwaway keys. An Ed25519 receipt, a dual-approved rotation, an ML-DSA-44 attestation and a two-person DEMO policy decision all reference the same observation. The nonce is its SHA-256 digest. Reopening SQLite verifies both historical records and refuses replay. These are experimental observer records, not v2 provider receipts. No claim is made that Solana accepted ML-DSA or that original transaction participants approved the demonstration.

The SQLite file stores public keys, signed rotations, checkpoints and approval evidence. Keep it in a trusted directory. Database replacement or rollback, external policy provisioning, key recovery, persistent reputation and atomic on-chain settlement are outside the demonstration. Local nonce uniqueness applies to one database only. Remove the test database to discard the run. Revert the integration files to remove the CLI.
