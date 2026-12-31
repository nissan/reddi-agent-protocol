import { createPublicKey } from 'node:crypto';
import { VersionedTransaction } from '@solana/web3.js';
import { accepts } from './verify.mjs';

// Public signature display encoding, matching the RAP receipt test fixtures.
export function displaySignature(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let text = '';
  while (value > 0n) {
    text = alphabet[Number(value % 58n)] + text;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = '1' + text;
  }
  return text;
}

export function verifyWire(transaction, reference, program) {
  if (!Array.isArray(transaction) || transaction[1] !== 'base64') return false;
  const wire = Buffer.from(transaction[0], 'base64');
  const tx = VersionedTransaction.deserialize(wire);
  if (!wire.equals(Buffer.from(tx.serialize())) || !tx.signatures.length ||
      displaySignature(tx.signatures[0]) !== reference) return false;
  const { staticAccountKeys, compiledInstructions } = tx.message;
  if (!compiledInstructions.some(ix => staticAccountKeys[ix.programIdIndex]?.toBase58() === program)) return false;
  const bytes = Buffer.from(tx.message.serialize());
  return tx.signatures.every((sig, index) => {
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519',
      x: staticAccountKeys[index].toBuffer().toString('base64url') } });
    return accepts(key, bytes, { scheme: 'ed25519', signature: Buffer.from(sig).toString('base64') }, ['ed25519']);
  });
}
