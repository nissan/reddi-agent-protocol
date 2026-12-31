import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory, changes } from './inventory.mjs';

test('release changes identify owners, upgrades, removals and unresolved service evidence', () => {
  const sdk = version => ({ component: 'sdk', owner: 'sdk-team', dependencies: ['@solana/web3.js'],
    lock: { packages: { 'node_modules/@solana/web3.js': { version, resolved: 'private-url' } } } });
  const service = { component: 'service', dependencies: ['tweetnacl'] };
  const before = inventory('r1', [sdk('1.98.3'), service]);
  const after = inventory('r2', [service, sdk('1.98.4')]);
  const { rows } = changes(before, after);
  assert.equal(rows[0].before.version, '1.98.3');
  assert.equal(rows[0].after.version, '1.98.4');
  assert.equal(rows[0].after.owner, 'sdk-team');
  assert.equal(rows[1].after.version, 'unknown');
  assert.equal(rows[1].after.owner, 'unknown');
  assert.equal(JSON.stringify(rows).includes('private-url'), false);
  assert.equal(changes(after, inventory('r3', [service])).rows[0].after, null);
});
