# Offline RAP signing rehearsal

Run `node --test scripts/rap-pq/*.test.mjs` from the repository root with a Node build supporting ML-DSA-44 (tested on 24.24.0). Expect eight passing tests. The fixtures use fixed intent data and fresh ephemeral keys. No wallet, chain, service or package install is required.

1. verify.mjs checks native Node signatures against locally configured key types. Never infer trust from a supplied proof.
2. rotation.mjs keeps an identity and its historical public keys across a dual-signed rotation. A caller can keep reputation indexed by the stable network and agent pair.
3. records.mjs signs ordered JSON header arrays over a payload digest. The detached rehearsal format is separate from RAP v2. Historical mode requires a locally observed record and must never authorise a new action.
4. treasury.mjs verifies an integer amount in base units and a single-use nonce. Expiry and the trusted current time use Unix seconds. A successful rehearsal changes only the instance's nonce set.

Use trusted enrolment, roster membership, policy versions and clock values. Pass plain data and Node public keys. One ID must correspond to one principal. Distinct keys alone cannot prove independent ownership.

All state disappears on exit. Never use these helpers to release funds. Production integration requires authenticated durable checkpoints, concurrency-safe key updates, revocation and recovery, and atomic replay protection tied to settlement. Neither these scripts nor the SDK policy wrapper changes Solana network signatures. Remove the rehearsal directory to roll back the examples.
