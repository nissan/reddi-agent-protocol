import { label } from './rotation.mjs';

const known = ['ed25519', 'ml-dsa-44'];
export function capabilityBytes(identity, expiry, schemes) {
  if (!Number.isSafeInteger(expiry) || expiry <= 0 || !Array.isArray(schemes) ||
      !schemes.length || schemes.length > known.length || new Set(schemes).size !== schemes.length ||
      !Array.from(schemes).every(s => known.includes(s))) throw Error('invalid capabilities');
  return Buffer.from(JSON.stringify(['rap.capabilities.1', label(identity.network),
    label(identity.agent), identity.epoch, expiry, schemes]));
}

// Local policy supplies the trusted identity, time in seconds and preference order.
export function negotiate(identity, offer, preferred, now) {
  try {
    if (!Number.isSafeInteger(now) || now < 0 || !Array.isArray(preferred)) return null;
    const { expiry, schemes, proof } = offer;
    if (!Array.isArray(schemes) || schemes.length > known.length) return null;
    const list = Array.from(schemes);
    const bytes = capabilityBytes(identity, expiry, list);
    if (expiry <= now || !identity.active(bytes, proof)) return null;
    return preferred.find(s => list.includes(s)) ?? null;
  } catch {
    return null;
  }
}
