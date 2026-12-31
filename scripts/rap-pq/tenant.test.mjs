import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, allowed } from './fixtures.mjs';
import { Identity } from './rotation.mjs';
import { capabilityBytes } from './capabilities.mjs';
import { permitted, requestBytes } from './tenant.mjs';

test('tenant, policy revision and actual signer must match', () => {
  const policy = { tenant: 'one', agent: 'a', network: 'local', revision: 1, allowed: ['ml-dsa-44'] };
  for (const scheme of allowed) {
    const signer = fixture(scheme), id = new Identity('local', 'a', signer.key, allowed);
    const offer = { expiry: 100, schemes: allowed, proof: signer.prove(capabilityBytes(id, 100, allowed)) };
    const payload = Buffer.from('demo');
    const proof = signer.prove(requestBytes(id, 'one', 1, payload));
    const check = p => permitted(p.tenant, p, id, offer, payload, proof, 50);
    assert.equal(check(policy), scheme === 'ml-dsa-44');
    assert.equal(check({ ...policy, tenant: 'two' }), false);
    assert.equal(check({ ...policy, revision: 2 }), false);
  }
});
