import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demonstrate, observe, program } from './devnet.mjs';
import { Journal, publicPem } from './journal.mjs';
import { fixture } from './fixtures.mjs';

const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
import { Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { displaySignature } from './wire.mjs';

const payer = Keypair.generate();
const example = new Transaction({ feePayer: payer.publicKey, recentBlockhash: PublicKey.default.toBase58() });
example.add(new TransactionInstruction({ keys: [], programId: new PublicKey(program), data: Buffer.alloc(0) }));
example.sign(payer);
const reference = displaySignature(example.signature);
const tx = { meta: { err: null }, slot: 10, transaction: [example.serialize().toString('base64'), 'base64'] };
function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rap-pq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'demo.sqlite');
}

test('read-only calls check genesis and finalized program evidence', async t => {
  const result = await observe(reference, (method, params) => {
    if (method === 'getGenesisHash') return genesis;
    assert.equal(method, 'getTransaction');
    assert.equal(params[1].commitment, 'finalized');
    return tx;
  });
  const path = database(t);
  assert.equal(demonstrate(path, result).epoch, 1);
  assert.throws(() => demonstrate(path, result), /UNIQUE/);
  const db = new DatabaseSync(path);
  assert.equal(db.prepare('SELECT count(*) AS n FROM decisions').get().n, 1);
  db.close();
});

test('reject other networks, failed transactions, wrong signatures and altered messages', async () => {
  await assert.rejects(observe(reference, () => 'other'));
  const altered = example.serialize();
  altered[altered.length - 36] ^= 1;
  await assert.rejects(observe('1'.repeat(88), m => m === 'getGenesisHash' ? genesis : tx));
  for (const other of [null, { ...tx, meta: { err: 'failed' } },
    { ...tx, transaction: [altered.toString('base64'), 'base64'] }]) {
    await assert.rejects(observe(reference, m => m === 'getGenesisHash' ? genesis : other));
  }
});

test('two writers cannot replace the same epoch and corrupted history fails closed', t => {
  const path = database(t);
  const a = new Journal(path), b = new Journal(path);
  t.after(() => { a.close(); b.close(); });
  const old = fixture();
  a.enrol(old.key, fixture().key);
  function change(journal, nonce) {
    const next = fixture('ml-dsa-44');
    const bytes = journal.identity('provider').rotationBytes(next.key, nonce);
    return { nonce, pem: publicPem(next.key), auth: old.prove(bytes), possession: next.prove(bytes) };
  }
  const one = change(a, 'one'), two = change(b, 'two');
  assert.ok(a.rotate('provider', 0, one));
  assert.equal(b.rotate('provider', 0, two), false);
  const db = new DatabaseSync(path);
  db.prepare('UPDATE rotations SET event=?').run(JSON.stringify({ ...one, nonce: 'edited' }));
  db.close();
  assert.throws(() => b.identity('provider'), /invalid rotation chain/);
});
