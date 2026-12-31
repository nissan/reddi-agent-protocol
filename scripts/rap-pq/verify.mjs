// Node 24.8+ offline rehearsal. Keys and allow-list come from local policy.
import { KeyObject, verify } from 'node:crypto';

export function validKey(key) {
  return key instanceof KeyObject && key.type === 'public' &&
    ['ed25519', 'ml-dsa-44'].includes(key.asymmetricKeyType);
}

export function accepts(key, bytes, proof, allowed) {
  try {
    if (!validKey(key) || !Array.isArray(allowed) || !Buffer.isBuffer(bytes)) return false;
    const scheme = key.asymmetricKeyType;
    if (proof?.scheme !== scheme || !allowed.includes(scheme)) return false;
    const encoded = proof.signature;
    const size = scheme === 'ed25519' ? 64 : 2420;
    if (typeof encoded !== 'string' || encoded.length !== Math.ceil(size / 3) * 4) return false;
    const sig = Buffer.from(encoded, 'base64');
    return sig.length === size && sig.toString('base64') === encoded &&
      verify(null, bytes, key, sig);
  } catch {
    return false;
  }
}
