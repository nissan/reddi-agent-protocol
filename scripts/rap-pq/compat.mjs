// Read-only baseline. Never infer validator support from a local crypto library.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { reference, program } from './devnet.mjs';
import { verifyWire } from './wire.mjs';

const memo = 'XGybEFTjjDqeAqCgND3KNDN2fAwqi822D6m5kVrBQ5PozekvY9ALGpCu5i8xPqTN1ziNCh4Gh1cDR7kSKMaqJog';
const client = createRequire(import.meta.url)('@solana/web3.js/package.json').version;

export function verifySample(tx, signature, address, scheme) {
  if (scheme !== 'ed25519') return { status: 'unsupported', reason: 'No native verifier configured for this scheme' };
  if (tx?.meta?.err !== null || !verifyWire(tx.transaction, signature, address)) throw Error('invalid transaction');
  return { status: 'verified', signature, slot: tx.slot, bytes: Buffer.from(tx.transaction[0], 'base64').length,
    units: tx.meta.computeUnitsConsumed ?? null, lamports: tx.meta.fee ?? null };
}

async function read(method, params = []) {
  const response = await fetch('https://api.devnet.solana.com', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.json();
  if (!response.ok || body.error || !body.result) throw Error('No reliable evidence for ' + method);
  return body.result;
}

export async function baseline() {
  if (await read('getGenesisHash') !== 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG') throw Error('wrong cluster');
  const rpcVersion = await read('getVersion');
  const samples = {};
  for (const [kind, signature, address] of [['escrow', reference, program], ['memo', memo, 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr']]) {
    const tx = await read('getTransaction', [signature, { commitment: 'finalized', encoding: 'base64', maxSupportedTransactionVersion: 0 }]);
    samples[kind] = verifySample(tx, signature, address, 'ed25519');
  }
  return { client, rpcVersion, samples, nativePQ: verifySample(null, null, null, 'ml-dsa-44') };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(await baseline()));
