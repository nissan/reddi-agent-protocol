/**
 * x402 version 2 for RAP's metered escrow (#1428).
 *
 * The standard version 2 handshake (x402-foundation/x402,
 * `specs/transports-v2/http.md`) carries three base64 JSON headers:
 * `PAYMENT-REQUIRED` on the 402, `PAYMENT-SIGNATURE` on the paid retry and
 * `PAYMENT-RESPONSE` on the answer. Networks are CAIP-2 ids.
 *
 * RAP's metered escrow is offered in `accepts[]` under its own scheme name,
 * `rap-escrow`. It is not `exact` or `upto`: on Solana those names mean a
 * direct transfer and a Solana Foundation payment channel. The lock, the
 * payer's signature, the settle and the receipt are the ones RAP already
 * uses; this file is only a second way to carry them.
 *
 * One difference from RAP's own client is forced by the standard client: it
 * hands a scheme the payment requirements and never the request body. So the
 * provider names the SHA-256 of the body it was sent in `extra.requestHash`
 * and the buyer signs that. The provider still checks the signature against
 * the body of the paid retry, so a signed payment cannot be moved to another
 * body. What the buyer gives up is hashing the body itself: it trusts the
 * provider it is about to pay to have named the hash of its own request.
 */
import { randomBytes } from 'node:crypto';
import { Keypair, PublicKey, Transaction, type Commitment, type TransactionInstruction } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ed25519Sign } from './ed25519';
import { ESCROW_DEVNET_MINTS, ESCROW_MAINNET_MINTS } from './escrow-readiness';
import { directPaymentCurrency, SOLANA_GENESIS_HASHES } from './payment';
import type { MeteredOffer, MeteredPaymentHeader } from './provider';
import {
  lockBoundDelegationHeaderValue,
  sessionDelegationHeaderValue,
  sessionDelegationMemoInstruction,
  sessionSignatureHeaderValue,
  type SessionDelegation,
  type Signer,
} from './session-auth';
import { buildLockTokenEscrowInstruction, tokenEscrowAddresses, treasuryTokenAccount } from './token-escrow';
import type { SolanaPaymentNetwork } from './types';

/** The x402 protocol version these envelopes carry. */
export const X402_V2 = 2;
/** RAP's metered escrow as an x402 version 2 scheme. The one place the name is written. */
export const RAP_ESCROW_SCHEME = 'rap-escrow';
export const PAYMENT_REQUIRED_HEADER = 'payment-required';
export const PAYMENT_SIGNATURE_HEADER = 'payment-signature';
export const PAYMENT_RESPONSE_HEADER = 'payment-response';
/** The longest `PAYMENT-SIGNATURE` value read. A RAP payment is under 2 KB. */
export const X402_V2_MAX_HEADER_CHARS = 8192;
/** The V1 escrow program: the same address on devnet and mainnet. A buyer pins it and never takes it from an offer. */
export const RAP_ESCROW_PROGRAM_ID = new PublicKey('DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu');

const GENESIS_HASH = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_32 = /^[0-9a-f]{32}$/;
const BASE_UNITS = /^(0|[1-9][0-9]{0,19})$/;

/** A Solana cluster's CAIP-2 id: `solana:` and the first 32 characters of its genesis hash. */
export function solanaCaip2(genesisHash: string): string {
  if (!GENESIS_HASH.test(genesisHash)) throw new Error('genesis hash must be a base58 hash');
  return `solana:${genesisHash.slice(0, 32)}`;
}

/** The CAIP-2 id of a public cluster RAP names. */
export function caip2ForNetwork(network: SolanaPaymentNetwork): string {
  return solanaCaip2(SOLANA_GENESIS_HASHES[network]);
}

/** The RAP network name of a CAIP-2 id, when it is one of the public clusters. */
export function networkForCaip2(caip2: string): SolanaPaymentNetwork | undefined {
  return (Object.keys(SOLANA_GENESIS_HASHES) as SolanaPaymentNetwork[]).find((network) => caip2ForNetwork(network) === caip2);
}

export interface X402V2Resource {
  url: string;
  description?: string;
  mimeType?: string;
}

export interface X402V2Requirements {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

export interface X402V2PaymentRequired {
  x402Version: 2;
  error?: string;
  resource: X402V2Resource;
  accepts: X402V2Requirements[];
}

export interface X402V2SettleResponse {
  success: boolean;
  errorReason?: string;
  payer?: string;
  transaction: string;
  network: string;
  amount?: string;
  extra?: Record<string, unknown>;
}

const toBase64 = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

function fromBase64(value: string): unknown {
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) return undefined;
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * A metered offer as the `accepts[]` entry for RAP's escrow scheme. `amount`
 * is what the buyer locks: the most it can be charged. The price and the
 * least a lock may hold ride in `extra`; the estimate and anything long stay
 * in the 402's body, so the header stays small.
 */
export function rapEscrowRequirements(input: { offer: MeteredOffer; network: string; requestHash: string; maxTimeoutSeconds?: number; lockMemoDelegation?: boolean }): X402V2Requirements {
  if (!HEX_64.test(input.requestHash)) throw new Error('requestHash must be the SHA-256 of the request body, 64 lowercase hex characters');
  const { offer } = input;
  return {
    scheme: RAP_ESCROW_SCHEME,
    network: input.network,
    asset: offer.mint,
    amount: offer.suggestedMaxChargeBaseUnits,
    payTo: offer.payTo,
    maxTimeoutSeconds: input.maxTimeoutSeconds ?? 60,
    extra: {
      escrowProgramId: offer.escrowProgramId,
      minimumLock: offer.minimumLockBaseUnits,
      requestHash: input.requestHash,
      currency: offer.currency,
      inputPerMillion: offer.inputPerMillion,
      outputPerMillion: offer.outputPerMillion,
      maxOutputTokens: offer.maxOutputTokens,
      ...(input.lockMemoDelegation ? { lockMemoDelegation: true } : {}),
    },
  };
}

/** The value of `PAYMENT-REQUIRED`. */
export function encodePaymentRequired(input: { resource: X402V2Resource; accepts: X402V2Requirements[]; error?: string }): string {
  const required: X402V2PaymentRequired = { x402Version: X402_V2, ...(input.error ? { error: input.error } : {}), resource: input.resource, accepts: input.accepts };
  return toBase64(required);
}

/** A `PAYMENT-REQUIRED` value read back, or undefined when it is not a version 2 one. */
export function decodePaymentRequired(value: string): X402V2PaymentRequired | undefined {
  const parsed = fromBase64(value) as Partial<X402V2PaymentRequired> | undefined;
  if (!parsed || typeof parsed !== 'object' || parsed.x402Version !== X402_V2 || !Array.isArray(parsed.accepts) || !parsed.resource || typeof parsed.resource.url !== 'string') return undefined;
  return parsed as X402V2PaymentRequired;
}

/** The value of `PAYMENT-RESPONSE`. */
export function encodePaymentResponse(response: X402V2SettleResponse): string {
  return toBase64(response);
}

/** A `PAYMENT-RESPONSE` value read back. */
export function decodePaymentResponse(value: string): X402V2SettleResponse | undefined {
  const parsed = fromBase64(value) as Partial<X402V2SettleResponse> | undefined;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.success !== 'boolean' || typeof parsed.transaction !== 'string' || typeof parsed.network !== 'string') return undefined;
  return parsed as X402V2SettleResponse;
}

/** What a RAP escrow payment carries in the envelope's `payload`. */
export interface RapEscrowPayload {
  escrow: string;
  payer: string;
  /** The 16-byte lock nonce as 32 lowercase hex characters. */
  nonce: string;
  /** The value RAP's own client sends in `x402-session-delegation`. */
  delegation: string;
  /** The value RAP's own client sends in `x402-session-signature`. */
  signature: string;
}

export type RapEscrowPaymentRefusal =
  | 'payment_malformed'
  | 'unsupported_x402_version'
  | 'unsupported_scheme'
  | 'network_mismatch'
  | 'asset_mismatch'
  | 'pay_to_mismatch';

export type RapEscrowPaymentRead =
  | { ok: true; payment: MeteredPaymentHeader; payload: RapEscrowPayload; accepted: X402V2Requirements }
  | { ok: false; reason: RapEscrowPaymentRefusal; message: string };

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Provider side: a `PAYMENT-SIGNATURE` value as a RAP escrow payment.
 *
 * `offered` is what this provider offers now. The envelope's `accepted` must
 * name the same scheme, network, asset and wallet, or the payment is refused
 * before any account is read. `accepted.amount` is never used for money: the
 * lock on chain says what was locked.
 */
export function readRapEscrowPayment(value: string, offered: Pick<X402V2Requirements, 'network' | 'asset' | 'payTo'>): RapEscrowPaymentRead {
  const malformed = (message: string): RapEscrowPaymentRead => ({ ok: false, reason: 'payment_malformed', message });
  if (value.length > X402_V2_MAX_HEADER_CHARS) return malformed('The PAYMENT-SIGNATURE header is too long.');
  const envelope = fromBase64(value) as { x402Version?: unknown; accepted?: Partial<X402V2Requirements> | null; payload?: Partial<RapEscrowPayload> | null } | undefined;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return malformed('PAYMENT-SIGNATURE must be base64 of a JSON payment.');
  if (envelope.x402Version !== X402_V2) return { ok: false, reason: 'unsupported_x402_version', message: 'PAYMENT-SIGNATURE carries x402 version 2 payments only.' };
  const { accepted, payload } = envelope;
  if (!accepted || typeof accepted !== 'object' || !payload || typeof payload !== 'object') return malformed('A payment names what it accepted and carries a payload.');
  if (accepted.scheme !== RAP_ESCROW_SCHEME) return { ok: false, reason: 'unsupported_scheme', message: `This provider takes the ${RAP_ESCROW_SCHEME} scheme through PAYMENT-SIGNATURE.` };
  if (accepted.network !== offered.network) return { ok: false, reason: 'network_mismatch', message: `This provider is paid on ${offered.network}.` };
  if (accepted.asset !== offered.asset) return { ok: false, reason: 'asset_mismatch', message: `This provider is paid in the token ${offered.asset}.` };
  if (accepted.payTo !== offered.payTo) return { ok: false, reason: 'pay_to_mismatch', message: 'The payment names another provider wallet.' };
  if (!isText(payload.escrow) || !isText(payload.payer) || !isText(payload.nonce) || !isText(payload.delegation) || !isText(payload.signature)) {
    return malformed('A RAP escrow payment names the escrow, the payer, the nonce, the delegation and the signature.');
  }
  if (!HEX_32.test(payload.nonce)) return malformed('A RAP escrow payment names the 16-byte escrow nonce as 32 lowercase hex characters.');
  let escrow: PublicKey;
  let payer: PublicKey;
  try {
    escrow = new PublicKey(payload.escrow);
    payer = new PublicKey(payload.payer);
  } catch {
    return malformed('A RAP escrow payment names the payer and the escrow by address.');
  }
  return {
    ok: true,
    payment: { escrow, payer, nonce: Uint8Array.from(Buffer.from(payload.nonce, 'hex')) },
    payload: { escrow: payload.escrow, payer: payload.payer, nonce: payload.nonce, delegation: payload.delegation, signature: payload.signature },
    accepted: accepted as X402V2Requirements,
  };
}

/* ------------------------------------------------------------------------ */
/* Buyer side: a scheme for the standard x402 client                         */
/* ------------------------------------------------------------------------ */

/** The part of a `Connection` the scheme uses. */
export interface RapEscrowSchemeConnection {
  getGenesisHash(): Promise<string>;
  getAccountInfo(address: PublicKey, commitment?: Commitment): Promise<{ owner: PublicKey } | null>;
  getLatestBlockhash(commitment?: Commitment): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  sendRawTransaction(raw: Buffer | Uint8Array): Promise<string>;
  confirmTransaction(strategy: { signature: string; blockhash: string; lastValidBlockHeight: number }, commitment?: Commitment): Promise<{ value: { err: unknown } }>;
}

/** The buyer's wallet. `signMessage` is what most providers need; without it only a provider that takes the delegation in the lock's memo can be paid. */
export interface RapEscrowSchemeSigner {
  publicKey: PublicKey;
  signTransaction(transaction: Transaction): Promise<Transaction>;
  signMessage?: Signer;
}

export interface RapEscrowSchemeOptions {
  connection: RapEscrowSchemeConnection;
  signer: RapEscrowSchemeSigner;
  /** The most one call may lock, in the token's base units. An offer asking for more is refused. Required: there is no safe default. */
  maxLockBaseUnits: bigint;
  /** Mints this buyer pays in besides the escrow program's known ones. Ignored on mainnet, where the list is fixed. */
  extraMints?: readonly PublicKey[];
  /** For a local cluster only: the escrow program there. Ignored on mainnet and devnet. */
  localProgramId?: PublicKey;
  /** Seconds the payer's delegation lasts. Default 600. */
  delegationSeconds?: number;
  now?: () => number;
}

/** The lock behind a payment the scheme made, for a refund once its window opens. */
export interface RapEscrowLock {
  escrow: PublicKey;
  payTo: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
  nonce: Uint8Array;
  amount: bigint;
  lockSignature: string;
  requestHash: string;
  expiresAt: number;
}

export interface RapEscrowScheme {
  readonly scheme: typeof RAP_ESCROW_SCHEME;
  createPaymentPayload(x402Version: number, requirements: X402V2Requirements, context?: unknown): Promise<{ x402Version: number; payload: Record<string, unknown> }>;
  /**
   * The US dollar tokens the escrow program takes, for the standard client's own spend cap (a dollar a payment unless
   * the buyer sets another). AUDD is not a dollar token: a buyer who pays in it names it in the client's `allowedAssets`.
   */
  findDefaultAsset(asset: string, network: string): { asset: string; decimals: number; symbol: string } | undefined;
  /** Every lock this scheme made, newest last. A lock the provider never used can be refunded by the payer after its refund window. */
  locks(): readonly RapEscrowLock[];
}

const DOLLAR_SYMBOLS = ['USDC', 'PYUSD', 'USDG'];

/** A US dollar token of the escrow program on a public cluster, by mint and CAIP-2 id. */
export function rapEscrowDollarAsset(asset: string, network: string): { asset: string; decimals: number; symbol: string } | undefined {
  const cluster = networkForCaip2(network);
  const mints = cluster === 'solana-mainnet-beta' ? ESCROW_MAINNET_MINTS : cluster === 'solana-devnet' ? ESCROW_DEVNET_MINTS : [];
  const found = mints.find((m) => m.mint.toBase58() === asset);
  // The devnet entry is labelled "USDC (devnet)".
  const symbol = found ? DOLLAR_SYMBOLS.find((s) => found.symbol === s || found.symbol.startsWith(`${s} `)) : undefined;
  const decimals = symbol ? directPaymentCurrency(symbol)?.decimals : undefined;
  return symbol && decimals !== undefined ? { asset, decimals, symbol } : undefined;
}

/** A scheme signer for a keypair held in memory, as a server-side agent has. It signs messages, so any provider can be paid. */
export function keypairSchemeSigner(keypair: Keypair): RapEscrowSchemeSigner {
  return {
    publicKey: keypair.publicKey,
    signTransaction: async (transaction) => {
      transaction.partialSign(keypair);
      return transaction;
    },
    signMessage: (message) => ed25519Sign(keypair, message),
  };
}

/** Why the scheme would not pay an offer. Thrown before any transaction is signed. */
export class RapEscrowOfferRefused extends Error {
  constructor(public readonly reason: string, message: string) {
    super(message);
    this.name = 'RapEscrowOfferRefused';
  }
}

/**
 * RAP's metered escrow as a scheme for the standard x402 version 2 client:
 *
 *   const client = new x402Client().register('solana:*', rapEscrowScheme({ connection, signer, maxLockBaseUnits: 500_000n }));
 *   const pay = wrapFetchWithPayment(fetch, client);
 *
 * On a 402 it checks the offer, locks `amount` in a metered escrow payable to
 * the provider, and returns the lock with the payer's signature. The provider
 * settles what the call cost and the escrow returns the rest.
 */
export function rapEscrowScheme(options: RapEscrowSchemeOptions): RapEscrowScheme {
  const { connection, signer } = options;
  const now = options.now ?? Date.now;
  const made: RapEscrowLock[] = [];
  const payloads = new Map<string, { lock: RapEscrowLock; payload: RapEscrowPayload }>();
  let genesis: Promise<string> | undefined;
  if (options.maxLockBaseUnits <= 0n) throw new Error('maxLockBaseUnits must be positive');

  const refuse = (reason: string, message: string): never => {
    throw new RapEscrowOfferRefused(reason, message);
  };

  async function createPaymentPayload(x402Version: number, requirements: X402V2Requirements): Promise<{ x402Version: number; payload: Record<string, unknown> }> {
    if (x402Version !== X402_V2) refuse('unsupported_x402_version', 'RAP escrow is offered in x402 version 2 only.');
    if (requirements.scheme !== RAP_ESCROW_SCHEME) refuse('unsupported_scheme', `This scheme pays ${RAP_ESCROW_SCHEME} offers only.`);
    const genesisHash = await (genesis ??= connection.getGenesisHash().catch((error) => {
      genesis = undefined;
      throw error;
    }));
    if (requirements.network !== solanaCaip2(genesisHash)) refuse('network_mismatch', `The offer is on ${requirements.network}; this wallet's connection is on ${solanaCaip2(genesisHash)}.`);
    const mainnet = genesisHash === SOLANA_GENESIS_HASHES['solana-mainnet-beta'];
    const publicCluster = mainnet || genesisHash === SOLANA_GENESIS_HASHES['solana-devnet'];
    const extra = requirements.extra ?? {};

    // The program is pinned here. An offer that names another one could send the lock to a look-alike.
    const programId = publicCluster || !options.localProgramId ? RAP_ESCROW_PROGRAM_ID : options.localProgramId;
    if (extra.escrowProgramId !== programId.toBase58()) refuse('program_mismatch', 'The offer names an escrow program this buyer does not know. Nothing was locked.');

    let mint: PublicKey;
    let payTo: PublicKey;
    try {
      mint = new PublicKey(requirements.asset);
      payTo = new PublicKey(requirements.payTo);
    } catch {
      return refuse('offer_malformed', 'The offer must name the token and the provider wallet by address.');
    }
    const known = mainnet ? ESCROW_MAINNET_MINTS : [...ESCROW_MAINNET_MINTS, ...ESCROW_DEVNET_MINTS];
    const knownMint = known.find((m) => m.mint.equals(mint));
    if (!knownMint && (mainnet || !(options.extraMints ?? []).some((m) => m.equals(mint)))) refuse('asset_not_allowed', `This buyer does not pay in the token ${mint.toBase58()}.`);

    if (!BASE_UNITS.test(requirements.amount) || !BASE_UNITS.test(String(extra.minimumLock))) refuse('offer_malformed', 'The offer must name the amount to lock and the minimum as whole base units.');
    const amount = BigInt(requirements.amount);
    if (amount <= 0n || amount > 0xffffffffffffffffn) refuse('offer_malformed', 'The amount to lock must be a positive 64-bit number.');
    if (amount < BigInt(String(extra.minimumLock))) refuse('offer_malformed', 'The offer asks for a lock below its own minimum.');
    if (amount > options.maxLockBaseUnits) refuse('over_buyer_limit', `The offer asks to lock ${amount} base units; this buyer locks at most ${options.maxLockBaseUnits} for one call.`);
    const requestHash = extra.requestHash;
    if (typeof requestHash !== 'string' || !HEX_64.test(requestHash)) return refuse('offer_malformed', 'The offer must name the SHA-256 of the request it answers.');

    // The same call again presents the lock already made for it, while its delegation still has a minute to run.
    const key = `${payTo.toBase58()}:${mint.toBase58()}:${requestHash}`;
    const earlier = payloads.get(key);
    if (earlier && earlier.lock.amount >= BigInt(String(extra.minimumLock)) && earlier.lock.expiresAt - 60 > Math.floor(now() / 1000) && (await connection.getAccountInfo(earlier.lock.escrow, 'confirmed')) !== null) {
      return { x402Version: X402_V2, payload: { ...earlier.payload } };
    }

    let tokenProgram: PublicKey;
    if (knownMint) tokenProgram = knownMint.tokenProgram;
    else {
      const account = await connection.getAccountInfo(mint, 'confirmed');
      if (!account || (!account.owner.equals(TOKEN_PROGRAM_ID) && !account.owner.equals(TOKEN_2022_PROGRAM_ID))) return refuse('asset_not_allowed', 'The offered token is not an SPL token mint on this cluster.');
      tokenProgram = account.owner;
    }

    const payer = signer.publicKey;
    const nonce = Uint8Array.from(randomBytes(16));
    const { escrow } = tokenEscrowAddresses({ programId, payer, nonce });
    const expiresAt = Math.floor(now() / 1000) + (options.delegationSeconds ?? 600);
    // A wallet that signs messages signs the request itself. One that cannot hands this one call to a fresh key, named in the lock's memo.
    const memoBound = !signer.signMessage;
    const callKey = memoBound ? Keypair.generate() : undefined;
    const signRequest: Signer = callKey ? (message) => ed25519Sign(callKey, message) : signer.signMessage!;
    const delegation: SessionDelegation = { genesisHash, escrow: escrow.toBase58(), provider: payTo.toBase58(), sessionKey: (callKey?.publicKey ?? payer).toBase58(), expiresAt };
    if (memoBound && extra.lockMemoDelegation !== true) refuse('wallet_cannot_sign_messages', 'This provider needs the payer to sign a message, and this wallet signs transactions only. Nothing was locked.');

    const instructions: TransactionInstruction[] = [
      buildLockTokenEscrowInstruction({
        programId,
        tokenProgram,
        payer,
        payee: payTo,
        mint,
        source: treasuryTokenAccount({ mint, tokenProgram }, payer),
        recipient: treasuryTokenAccount({ mint, tokenProgram }, payTo),
        amount,
        nonce,
        metered: true,
      }),
      ...(memoBound ? [sessionDelegationMemoInstruction(delegation, payer)] : []),
    ];
    const latest = await connection.getLatestBlockhash('confirmed');
    const transaction = new Transaction({ feePayer: payer, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }).add(...instructions);
    const signed = await signer.signTransaction(transaction);
    const lockSignature = await connection.sendRawTransaction(signed.serialize());
    const confirmed = await connection.confirmTransaction({ signature: lockSignature, ...latest }, 'confirmed');
    if (confirmed.value.err) throw new Error(`The lock transaction ${lockSignature} failed, so nothing was locked.`);

    const lock: RapEscrowLock = { escrow, payTo, mint, tokenProgram, nonce, amount, lockSignature, requestHash, expiresAt };
    made.push(lock);
    const payload: RapEscrowPayload = {
      escrow: escrow.toBase58(),
      payer: payer.toBase58(),
      nonce: Buffer.from(nonce).toString('hex'),
      delegation: memoBound ? lockBoundDelegationHeaderValue(delegation, lockSignature) : await sessionDelegationHeaderValue(delegation, signer.signMessage!),
      signature: await sessionSignatureHeaderValue({ genesisHash, action: 'single', escrow: escrow.toBase58(), sequence: 0, bodyHash: requestHash }, signRequest),
    };
    payloads.set(key, { lock, payload });
    return { x402Version: X402_V2, payload: { ...payload } };
  }

  return { scheme: RAP_ESCROW_SCHEME, createPaymentPayload, findDefaultAsset: rapEscrowDollarAsset, locks: () => made.slice() };
}
