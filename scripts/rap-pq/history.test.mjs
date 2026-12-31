import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Journal, publicPem } from './journal.mjs';
import { headerFor, recordBytes } from './records.mjs';
import { fixture } from './fixtures.mjs';

test('only a previously checkpointed receipt survives retirement and restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rap-history-'));
  const path = join(dir, 'archive.sqlite');
  let db = new Journal(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const old = fixture(), next = fixture('ml-dsa-44');
  db.enrol(old.key, fixture().key);
  const id = db.identity('provider');
  const original = Buffer.from('accepted'), other = Buffer.from('unseen');
  const header = headerFor(id, 'receipt', original);
  const proof = old.prove(recordBytes(header));
  assert.ok(db.record('receipt', original, header, proof));
  const bytes = id.rotationBytes(next.key, 'rotate');
  assert.ok(db.rotate('provider', 0, { pem: publicPem(next.key), nonce: 'rotate',
    auth: old.prove(bytes), possession: next.prove(bytes) }));
  db.close();
  db = new Journal(path);
  assert.ok(db.record('receipt', original, header, proof, true));
  const stale = headerFor(id, 'receipt', other);
  const late = old.prove(recordBytes(stale));
  for (const historical of [true, false]) assert.equal(db.record('receipt', other, stale, late, historical), false);
});
