import test from 'node:test';
import assert from 'node:assert/strict';
import { Identity } from './rotation.mjs';
import { allowed, fixture } from './fixtures.mjs';

test('rotation requires both keys, prevents replay and preserves historical lookup', () => {
  const old = fixture(), next = fixture('ml-dsa-44');
  const agent = new Identity('local', 'agent1', old.key, allowed);
  const bytes = agent.rotationBytes(next.key, 'n1');
  const auth = old.prove(bytes), possession = next.prove(bytes);
  const apply = () => agent.rotate(0, next.key, 'n1', auth, possession);
  assert.equal(agent.rotate(0, next.key, 'n1', possession, possession), false);
  assert.equal(agent.rotate(0, next.key, 'n1', auth, auth), false);
  assert.equal(new Identity('other', 'agent1', old.key, allowed).rotate(0, next.key, 'n1', auth, possession), false);
  assert.ok(apply());
  assert.equal(apply(), false);
  assert.equal(agent.agent, 'agent1');
  assert.equal(agent.keyAt(0), old.key);
  assert.equal(agent.active(bytes, auth), false);
  assert.ok(agent.active(bytes, possession));
  const back = agent.rotationBytes(old.key, 'n2');
  assert.equal(agent.rotate(1, old.key, 'n2', next.prove(back), old.prove(back)), false);
});
