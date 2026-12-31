import test from 'node:test';
import assert from 'node:assert/strict';
import { allowed, fixture } from './fixtures.mjs';
import { Identity } from './rotation.mjs';
import { Archive, headerFor, recordBytes } from './records.mjs';

for (const kind of ['receipt', 'attestation']) {
  test(kind + ' binds format, context and payload and requires an archive checkpoint', () => {
    const old = fixture(), next = fixture('ml-dsa-44');
    const id = new Identity('local', 'alice', old.key, allowed);
    const archive = new Archive(id), data = Buffer.from('fixture');
    const h = headerFor(id, kind, data), p = old.prove(recordBytes(h));
    assert.ok(archive.check(kind, data, h, p));
    for (let i = 0; i < h.length; i++) {
      const changed = h.with(i, 'other');
      assert.equal(archive.check(kind, data, changed, old.prove(recordBytes(changed))), false);
    }
    assert.equal(archive.check(kind, Buffer.from('changed'), h, p), false);
    const change = id.rotationBytes(next.key, 'nonce');
    assert.ok(id.rotate(0, next.key, 'nonce', old.prove(change), next.prove(change)));
    assert.equal(archive.check(kind, data, h, p), false);
    assert.ok(archive.check(kind, data, h, p, true));
    assert.equal(new Archive(id).check(kind, data, h, p, true), false);
    const current = headerFor(id, kind, data);
    assert.ok(archive.check(kind, data, current, next.prove(recordBytes(current))));
  });
}
