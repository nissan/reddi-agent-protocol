import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures.mjs';
import { Identity } from './rotation.mjs';

test('a valid possession proof cannot override local scheme restrictions', () => {
  const current = fixture(), next = fixture('ml-dsa-44');
  const id = new Identity('devnet', 'observer', current.key, ['ed25519']);
  const bytes = id.rotationBytes(next.key, 'policy');
  assert.equal(id.rotate(0, next.key, 'policy', current.prove(bytes), next.prove(bytes)), false);
  assert.equal(id.epoch, 0);
  assert.ok(id.active(bytes, current.prove(bytes)));
});
