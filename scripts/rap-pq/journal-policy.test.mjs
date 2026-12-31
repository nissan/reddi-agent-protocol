import test from 'node:test';
import assert from 'node:assert/strict';
import { Journal } from './journal.mjs';
import { fixture } from './fixtures.mjs';

test('duplicate key enrolment rolls back both identities', t => {
  const journal = new Journal(':memory:');
  t.after(() => journal.close());
  const key = fixture().key;
  assert.throws(() => journal.enrol(key, key), /UNIQUE/);
  assert.throws(() => journal.identity('provider'), /unknown agent/);
  journal.enrol(key, fixture().key);
  assert.equal(journal.identity('provider').epoch, 0);
});
