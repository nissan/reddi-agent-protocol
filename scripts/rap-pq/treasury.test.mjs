import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, allowed } from './fixtures.mjs';
import { Identity } from './rotation.mjs';
import { Treasury } from './treasury.mjs';

const intent = { recipient: 'vendor', mint: 'test', units: '1200', expiry: 100, nonce: 'n1' };
const member = (agent, signer) => new Identity('local', agent, signer.key, allowed);
const approval = (t, agent, signer) => ({ agent, proof: signer.prove(t.bytes(intent, agent)) });

test('independent approvals bind the entire intent and are single use', () => {
  const a = fixture(), b = fixture('ml-dsa-44');
  const roster = [member('a', a), member('b', b)];
  const t = new Treasury('local', 'vault', 1, 2, roster);
  const x = approval(t, 'a', a), y = approval(t, 'b', b);
  for (const invalid of [[], [x], [x, x], [x, { ...y, proof: x.proof }], [x, { ...y, agent: 'other' }]]) {
    assert.equal(t.rehearse(intent, invalid, 90), false);
  }
  for (const change of [{ units: '1201' }, { mint: 'other' }, { recipient: 'other' }, { nonce: 'n2' }, { expiry: 101 }]) {
    assert.equal(t.rehearse({ ...intent, ...change }, [x, y], 90), false);
  }
  assert.equal(new Treasury('local', 'vault', 2, 2, roster).rehearse(intent, [x, y], 90), false);
  assert.equal(t.rehearse(intent, [x, y], 100), false);
  assert.ok(t.rehearse(intent, [x, y], 90));
  assert.equal(t.rehearse(intent, [y, x], 90), false);
});

test('aliases cannot count the same key twice', () => {
  const a = fixture();
  const t = new Treasury('local', 'vault', 1, 2, [member('a', a), member('b', a)]);
  assert.equal(t.rehearse(intent, [approval(t, 'a', a), approval(t, 'b', a)], 90), false);
});

test('rotation invalidates a previously signed approval', () => {
  const a = fixture(), b = fixture(), next = fixture('ml-dsa-44');
  const id = member('a', a);
  const t = new Treasury('local', 'vault', 1, 2, [id, member('b', b)]);
  const x = approval(t, 'a', a), y = approval(t, 'b', b);
  const change = id.rotationBytes(next.key, 'rotate');
  assert.ok(id.rotate(0, next.key, 'rotate', a.prove(change), next.prove(change)));
  assert.equal(t.rehearse(intent, [x, y], 90), false);
  assert.ok(t.rehearse(intent, [approval(t, 'a', next), y], 90));
});
