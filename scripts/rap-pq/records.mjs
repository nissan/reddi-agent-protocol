import { createHash } from 'node:crypto';
import { accepts } from './verify.mjs';

function digest(data) {
  if (!Buffer.isBuffer(data)) throw Error('expected payload bytes');
  return createHash('sha256').update(data).digest('hex');
}

// Experimental detached format. Payload bytes are supplied by the caller.
export function headerFor(id, kind, payload) {
  if (!['receipt', 'attestation'].includes(kind)) throw Error('unknown kind');
  return ['rap.record.1', kind, id.network, id.agent, id.epoch,
    id.keyAt(id.epoch).asymmetricKeyType, digest(payload)];
}

export function recordBytes(header) {
  return Buffer.from(JSON.stringify(header));
}

// The archive stores a trusted checkpoint only after successful live verification.
export class Archive {
  #seen = new Set();
  #id;
  constructor(id) { this.#id = id; }
  check(kind, payload, header, proof, historical = false) {
    try {
      if (typeof historical !== 'boolean') return false;
      if (!Array.isArray(header) || header.length !== 7) return false;
      const expected = headerFor(this.#id, kind, payload);
      const epoch = header[4];
      const key = this.#id.keyAt(epoch);
      if (!key) return false;
      if (historical) {
        expected[4] = epoch;
        expected[5] = key.asymmetricKeyType;
      }
      if (!expected.every((v, i) => v === header[i])) return false;
      const bytes = recordBytes(expected);
      const snapshot = { scheme: proof.scheme, signature: proof.signature };
      if (!accepts(key, bytes, snapshot, [expected[5]])) return false;
      const checkpoint = digest(recordBytes([expected, snapshot.signature]));
      if (historical) return this.#seen.has(checkpoint);
      this.#seen.add(checkpoint);
      return true;
    } catch {
      return false;
    }
  }
}
