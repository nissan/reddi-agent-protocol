import { accepts, validKey } from './verify.mjs';

export function label(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw Error('invalid identifier');
  return value;
}

function encode(key) {
  if (!validKey(key)) throw Error('unsupported public key');
  return key.export({ format: 'der', type: 'spki' }).toString('base64');
}

// Trusted enrolment. Serial updates within one process only.
export class Identity {
  #keys;
  #allowed;
  constructor(network, agent, key, allowed) {
    this.network = label(network);
    this.agent = label(agent);
    if (!validKey(key) || !Array.isArray(allowed) || !allowed.includes(key.asymmetricKeyType)) throw Error('invalid enrolment');
    this.#allowed = [...allowed];
    this.#keys = [key];
    Object.freeze(this);
  }
  get epoch() { return this.#keys.length - 1; }
  keyAt(epoch) {
    return Number.isSafeInteger(epoch) && epoch >= 0 ? this.#keys[epoch] : undefined;
  }
  active(bytes, proof) {
    return accepts(this.keyAt(this.epoch), bytes, proof, this.#allowed);
  }
  rotationBytes(next, nonce) {
    return Buffer.from(JSON.stringify(['rap.rotate.1', this.network, this.agent, this.epoch,
      encode(this.keyAt(this.epoch)), encode(next), label(nonce)]));
  }
  rotate(epoch, next, nonce, authorisation, possession) {
    if (epoch !== this.epoch || !validKey(next) || this.#keys.some(k => k.equals(next))) return false;
    const bytes = this.rotationBytes(next, nonce);
    if (!this.active(bytes, authorisation) || !accepts(next, bytes, possession, this.#allowed)) return false;
    if (epoch !== this.epoch) return false;
    this.#keys.push(next);
    return true;
  }
}
