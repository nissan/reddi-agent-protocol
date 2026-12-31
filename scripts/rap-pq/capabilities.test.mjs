import test from 'node:test';
import assert from 'node:assert/strict';
import { Identity } from './rotation.mjs';
import { fixture, allowed } from './fixtures.mjs';
import { capabilityBytes, negotiate } from './capabilities.mjs';

test('only authenticated current offers intersect with local policy', () => {
  const a = fixture(), b = fixture('ml-dsa-44');
  const id = new Identity('local', 'a', a.key, allowed);
  const offer = { expiry: 101, schemes: allowed, proof: a.prove(capabilityBytes(id, 101, allowed)) };
  const select = (o, now = 100) => negotiate(id, o, ['ml-dsa-44'], now);
  assert.equal(select(offer), 'ml-dsa-44');
  assert.equal(select(offer, 101), null);
  assert.equal(select({ ...offer, expiry: 999 }), null);
  assert.equal(select({ ...offer, schemes: ['ml-dsa-44'] }), null);
  assert.equal(negotiate(id, offer, ['unknown'], 100), null);
  const change = id.rotationBytes(b.key, 'n');
  assert.ok(id.rotate(0, b.key, 'n', a.prove(change), b.prove(change)));
  assert.equal(select(offer), null);
});
