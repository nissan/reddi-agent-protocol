import test from 'node:test';
import assert from 'node:assert/strict';
import { allowed, fixture } from './fixtures.mjs';
import { Identity } from './rotation.mjs';
import { Archive, headerFor, recordBytes } from './records.mjs';

test('a valid receipt cannot be archived as another agent’s attestation or receipt', () => {
  const signer = fixture();
  const identity = name => new Identity('devnet', name, signer.key, allowed);
  const sender = identity('sender'), receiver = identity('receiver');
  const data = Buffer.from('one observation');
  const header = headerFor(sender, 'receipt', data);
  const proof = signer.prove(recordBytes(header));
  assert.equal(new Archive(sender).check('attestation', data, header, proof), false);
  assert.equal(new Archive(receiver).check('receipt', data, header, proof), false);
});
