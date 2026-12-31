import test from 'node:test';
import assert from 'node:assert/strict';
import { Identity } from './rotation.mjs';
import { fixture, allowed } from './fixtures.mjs';
import { Treasury } from './treasury.mjs';

test('reject invalid thresholds, duplicate roster IDs and foreign networks at enrolment', () => {
  const member = network => new Identity(network, 'alice', fixture().key, allowed);
  const alice = member('devnet');
  for (const threshold of [0, -1, 1.5, 2]) {
    assert.throws(() => new Treasury('devnet', 'demo', 1, threshold, [alice]), /threshold/);
  }
  for (const other of [member('devnet'), member('elsewhere')]) {
    assert.throws(() => new Treasury('devnet', 'demo', 1, 2, [alice, other]), /roster/);
  }
});
