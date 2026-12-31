import { accepts } from './verify.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createPublicKey } from 'node:crypto';
import { Identity } from './rotation.mjs';
import { Archive, headerFor, recordBytes } from './records.mjs';
import { Treasury } from './treasury.mjs';

export const network = 'solana-devnet';
const schemes = ['ed25519', 'ml-dsa-44'];
export const publicPem = key => key.export({ type: 'spki', format: 'pem' });

// Trusted local SQLite boundary. Replay the public rotation chain before every
// decision so stale handles cannot overwrite a concurrent rotation.
export class Journal {
  #db;
  constructor(path) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS roots(agent TEXT PRIMARY KEY, pem TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS rotations(agent TEXT, epoch INTEGER, event TEXT NOT NULL, PRIMARY KEY(agent,epoch));
      CREATE TABLE IF NOT EXISTS checkpoints(record TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS decisions(nonce TEXT PRIMARY KEY, evidence TEXT NOT NULL);
    `);
  }
  close() { this.#db.close(); }
  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
  enrol(provider, reviewer) {
    this.#transaction(() => {
      for (const [agent, key] of [['provider', provider], ['reviewer', reviewer]]) {
        new Identity(network, agent, key, schemes);
        this.#db.prepare('INSERT INTO roots VALUES (?,?)').run(agent, publicPem(key));
      }
    });
  }
  identity(agent) {
    const root = this.#db.prepare('SELECT pem FROM roots WHERE agent=?').get(agent);
    if (!root) throw Error('unknown agent');
    const id = new Identity(network, agent, createPublicKey(root.pem), schemes);
    for (const { epoch, event } of this.#db.prepare('SELECT epoch,event FROM rotations WHERE agent=? ORDER BY epoch').all(agent)) {
      const { pem, nonce, auth, possession } = JSON.parse(event);
      if (!id.rotate(epoch, createPublicKey(pem), nonce, auth, possession)) throw Error('invalid rotation chain');
    }
    return id;
  }
  rotate(agent, epoch, event) {
    return this.#transaction(() => {
      const encoded = JSON.stringify(event);
      const { pem, nonce, auth, possession } = JSON.parse(encoded);
      const id = this.identity(agent);
      if (!id.rotate(epoch, createPublicKey(pem), nonce, auth, possession)) return false;
      this.#db.prepare('INSERT INTO rotations VALUES (?,?,?)').run(agent, epoch, encoded);
      return true;
    });
  }
  record(kind, payload, header, proof, historical = false) {
    return this.#transaction(() => {
      const encoded = JSON.stringify([header, proof.scheme, proof.signature]);
      const [h, scheme, signature] = JSON.parse(encoded);
      const id = this.identity('provider');
      const archive = new Archive(id);
      if (historical === true) {
        if (!this.#db.prepare('SELECT 1 FROM checkpoints WHERE record=?').get(encoded)) return false;
        const key = id.keyAt(h[4]);
        if (!key) return false;
        const expected = headerFor(id, kind, payload);
        expected[4] = h[4];
        expected[5] = key.asymmetricKeyType;
        return recordBytes(expected).equals(recordBytes(h)) &&
          accepts(key, recordBytes(expected), { scheme, signature }, schemes);
      }
      if (historical !== false || !archive.check(kind, payload, h, { scheme, signature })) return false;
      this.#db.prepare('INSERT OR IGNORE INTO checkpoints VALUES (?)').run(encoded);
      return true;
    });
  }
  treasury() {
    return new Treasury(network, 'demo', 1, 2, ['provider', 'reviewer'].map(a => this.identity(a)));
  }
  decide(intent, approvals) {
    return this.#transaction(() => {
      const evidence = JSON.stringify({ intent, approvals });
      const data = JSON.parse(evidence);
      if (!this.treasury().rehearse(data.intent, data.approvals, Math.floor(Date.now()/1000))) return false;
      return this.#db.prepare('INSERT INTO decisions VALUES (?,?) ON CONFLICT(nonce) DO NOTHING')
        .run(data.intent.nonce, evidence).changes === 1;
    });
  }
}
