import test from 'node:test';
import assert from 'node:assert/strict';
import { compare } from './costs.mjs';
test('missing data never becomes zero cost', () => {
  const a = { workload: 'escrow-v1', status: 'verified', bytes: 590, units: 20329, lamports: 5000 };
  assert.equal(compare(a, { ...a, workload: 'memo' }).bytes, 'unavailable');
  assert.deepEqual(compare(a, { ...a, bytes: 600, units: null }), { bytes: 10, units: 'unavailable', lamports: 0 });
  assert.equal(compare(a, { ...a, status: 'unsupported' }).bytes, 'unavailable');
});
