import test from 'node:test';
import assert from 'node:assert/strict';
import { verifySample } from './compat.mjs';

test('unsupported requests never enter the legacy verifier', () => {
  for (const scheme of ['ml-dsa-44', 'unknown', undefined]) {
    assert.equal(verifySample(null, null, null, scheme).status, 'unsupported');
  }
  assert.throws(() => verifySample(null, null, null, 'ed25519'), /invalid transaction/);
});
