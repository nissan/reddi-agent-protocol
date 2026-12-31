import { closeSync, openSync } from 'node:fs';
import { verifyWire } from './wire.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Journal, publicPem } from './journal.mjs';
import { headerFor, recordBytes } from './records.mjs';
import { fixture } from './fixtures.mjs';

const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
// packages/provider-kit/src/config.ts
export const program = 'DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu';
export const reference = '4KKFbQP9pnwmKy5aNiDaC1C9jaHFKANNJ7MUhUgazt94Jz1HjZkzrN3VGkrv8TyPifRN1zM26okrE92sXEvewoeM';

async function rpc(method, params) {
  const response = await fetch('https://api.devnet.solana.com', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) throw Error('devnet HTTP ' + response.status);
  const { result, error } = await response.json();
  if (error || !result) throw Error(error?.message ?? 'missing devnet evidence');
  return result;
}

export async function observe(signature, read = rpc) {
  assert.match(signature, /^[1-9A-HJ-NP-Za-km-z]{80,88}$/);
  assert.equal(await read('getGenesisHash', []), genesis);
  const tx = await read('getTransaction', [signature, {
    commitment: 'finalized', encoding: 'base64', maxSupportedTransactionVersion: 0,
  }]);
  assert.equal(tx.meta.err, null);
  assert.ok(Number.isSafeInteger(tx.slot) && tx.slot > 0);
  assert.ok(verifyWire(tx.transaction, signature, program), 'invalid devnet transaction');
  return { genesis, program, signature, slot: tx.slot };
}

// Keys represent local observers, never the historical transaction's signers.
export function demonstrate(path, observation) {
  const data = recordBytes(['rap.observation.1', observation]);
  const nonce = createHash('sha256').update(data).digest('hex');
  const old = fixture(), next = fixture('ml-dsa-44'), reviewer = fixture();
  let journal = new Journal(path);
  try {
    journal.enrol(old.key, reviewer.key);
    const id = journal.identity('provider');
    const receipt = headerFor(id, 'receipt', data);
    const proof = old.prove(recordBytes(receipt));
    assert.ok(journal.record('receipt', data, receipt, proof));
    const change = id.rotationBytes(next.key, nonce);
    const event = { pem: publicPem(next.key), nonce, auth: old.prove(change), possession: next.prove(change) };
    assert.ok(journal.rotate('provider', 0, event));
    const attestation = headerFor(journal.identity('provider'), 'attestation', data);
    const signed = next.prove(recordBytes(attestation));
    assert.ok(journal.record('attestation', data, attestation, signed));
    const intent = { recipient: 'observer', mint: 'DEMO', units: '1', nonce,
      expiry: Math.floor(Date.now()/1000) + 600 };
    const treasury = journal.treasury();
    const approvals = [next, reviewer].map((signer, i) => {
      const agent = i ? 'reviewer' : 'provider';
      return { agent, proof: signer.prove(treasury.bytes(intent, agent)) };
    });
    assert.equal(journal.decide(intent, approvals.slice(0, 1)), false);
    assert.ok(journal.decide(intent, approvals));
    journal.close();
    journal = new Journal(path);
    assert.equal(journal.rotate('provider', 0, event), false);
    assert.equal(journal.record('receipt', data, receipt, proof), false);
    assert.ok(journal.record('receipt', data, receipt, proof, true));
    assert.equal(journal.record('receipt', Buffer.from('other'), receipt, proof, true), false);
    assert.ok(journal.record('attestation', data, attestation, signed, true));
    assert.equal(journal.decide(intent, approvals), false);
    return { observation, nonce, epoch: journal.identity('provider').epoch,
      historicalVerified: true, replayRejected: true, submitted: false };
  } finally {
    journal.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, signature = reference] = process.argv;
  if (!path || path === ':memory:') throw Error('provide a fresh database path');
  const evidence = await observe(signature);
  closeSync(openSync(path, 'wx', 0o600));
  console.log(JSON.stringify(demonstrate(path, evidence), null, 2));
}
