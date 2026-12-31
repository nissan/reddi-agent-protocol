// SIMD-0759 reference fixture only. Offsets belong to this pinned message.
// https://solana.com/upgrades/post-quantum-transaction-signing
import assert from 'node:assert/strict';
import { createHash, verify } from 'node:crypto';
import { PublicKey, SystemProgram } from '@solana/web3.js';

const sha = data => createHash('sha256').update(data).digest();
async function rpc(method, params = []) {
  const response = await fetch('https://edgenet.solana.com', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.json();
  if (!response.ok || body.error || !body.result) throw Error('missing Edgenet evidence: ' + method);
  return body.result;
}

assert.equal(await rpc('getGenesisHash'), 'AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC');
const version = await rpc('getVersion');
assert.equal(version['solana-core'], '5.0.0-alpha.2', 'unsupported reference node version');
const slot = 3518453;
const block = await rpc('getBlock', [slot, { commitment: 'finalized', encoding: 'base64',
  maxSupportedTransactionVersion: 2, rewards: false }]);
const tx = block.transactions[0];
assert.equal(tx.version, 2);
assert.equal(tx.meta.err, null);
const wire = Buffer.from(tx.transaction[0], 'base64');
assert.equal(sha(wire).toString('hex'), 'a5f0bcca9819b548a7100a49d1ff3c570983241c4f0ef9f5788989f633c64c20');
const message = wire.subarray(0, 902);
const proof = wire.subarray(902);
assert.equal(proof.length, 3734);
assert.equal(proof[0], 1);
const pub = proof.subarray(2, 1314);
const address = PublicKey.createProgramAddressSync([Buffer.from('typed-signer'), proof.subarray(0, 1),
  sha(pub), proof.subarray(1, 2)], SystemProgram.programId).toBuffer();
assert.ok(address.equals(message.subarray(42, 74)));
const key = Buffer.concat([Buffer.from('30820532300b06096086480165030403110382052100', 'hex'), pub]);
const check = bytes => verify(null, bytes, { key, format: 'der', type: 'spki', context: address }, proof.subarray(1314));
assert.ok(check(message));
const altered = Buffer.from(message);
altered[altered.length - 1] ^= 1;
assert.equal(check(altered), false);
console.log({ slot, version, node: process.version, verified: true, alteredRejected: true,
  bytes: wire.length, units: tx.meta.computeUnitsConsumed, lamports: tx.meta.fee });
