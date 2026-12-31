import { Identity, label } from './rotation.mjs';

// A trusted local roster assigns one stable ID per principal.
// This consumes rehearsal nonces in memory only and never submits transactions.
export class Treasury {
  #members = new Map();
  #spent = new Set();
  #threshold;
  #context;
  constructor(network, treasury, revision, threshold, roster) {
    if (!Number.isSafeInteger(threshold) || threshold < 1) throw Error('bad threshold');
    if (!Number.isSafeInteger(revision) || revision < 1) throw Error('bad revision');
    this.#context = ['rap.approve.1', label(network), label(treasury), revision];
    this.#threshold = threshold;
    for (const id of roster) {
      if (!(id instanceof Identity) || id.network !== network || this.#members.has(id.agent)) throw Error('invalid roster');
      this.#members.set(id.agent, id);
    }
    if (this.#members.size < threshold) throw Error('unreachable threshold');
  }

  bytes({ recipient, mint, units, expiry, nonce }, agent) {
    if (typeof units !== 'string' || !/^[1-9][0-9]{0,19}$/.test(units) ||
        BigInt(units) > 18446744073709551615n || !Number.isSafeInteger(expiry) || expiry < 1) throw Error('invalid intent');
    const id = this.#members.get(agent);
    if (!id) throw Error('unknown principal');
    return Buffer.from(JSON.stringify([...this.#context, label(recipient), label(mint),
      units, expiry, label(nonce), id.agent, id.epoch, id.keyAt(id.epoch).asymmetricKeyType]));
  }

  rehearse(intent, approvals, now) {
    try {
      const snapshot = { ...intent };
      if (!Number.isSafeInteger(now) || now < 0 || snapshot.expiry <= now ||
          !Array.isArray(approvals) || approvals.length > this.#members.size) return false;
      const principals = new Set(), keys = [];
      for (const { agent, proof } of approvals) {
        const id = this.#members.get(agent);
        if (!id || principals.has(agent)) return false;
        const key = id.keyAt(id.epoch);
        if (keys.some(k => k.equals(key)) || !id.active(this.bytes(snapshot, agent), proof)) return false;
        principals.add(agent);
        keys.push(key);
      }
      if (principals.size < this.#threshold || this.#spent.has(snapshot.nonce)) return false;
      this.#spent.add(snapshot.nonce);
      return true;
    } catch {
      return false;
    }
  }
}
