import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { accepts } from './verify.mjs';

for (const scheme of ['ed25519', 'ml-dsa-44']) {
  test(scheme + ' requires local approval and matching proof', () => {
    const { privateKey, publicKey } = generateKeyPairSync(scheme);
    const bytes = Buffer.from('rap-fixture-1');
    const proof = { scheme, signature: sign(null, bytes, privateKey).toString('base64') };
    assert.ok(accepts(publicKey, bytes, proof, [scheme]));
    assert.ok(!accepts(publicKey, bytes, proof, []));
    assert.ok(!accepts(publicKey, bytes, { ...proof, scheme: 'unknown' }, [scheme, 'unknown']));
    assert.ok(!accepts(publicKey, bytes, { ...proof, signature: proof.signature + '!' }, [scheme]));
    assert.ok(!accepts(publicKey, Buffer.from('other'), proof, [scheme]));
  });
}
