import { generateKeyPairSync, sign } from 'node:crypto';
export const allowed = ['ed25519', 'ml-dsa-44'];
export function fixture(scheme = 'ed25519') {
  const { publicKey, privateKey } = generateKeyPairSync(scheme);
  return { key: publicKey, prove: bytes => ({ scheme, signature: sign(null, bytes, privateKey).toString('base64') }) };
}
