import { Keypair, PublicKey, Transaction, type Commitment } from '@solana/web3.js';
import type { MeteredOffer, MeteredPaymentHeader } from './provider';
import { type Signer } from './session-auth';
import type { SolanaPaymentNetwork } from './types';
/** The x402 protocol version these envelopes carry. */
export declare const X402_V2 = 2;
/** RAP's metered escrow as an x402 version 2 scheme. The one place the name is written. */
export declare const RAP_ESCROW_SCHEME = "rap-escrow";
export declare const PAYMENT_REQUIRED_HEADER = "payment-required";
export declare const PAYMENT_SIGNATURE_HEADER = "payment-signature";
export declare const PAYMENT_RESPONSE_HEADER = "payment-response";
/** The longest `PAYMENT-SIGNATURE` value read. A RAP payment is under 2 KB. */
export declare const X402_V2_MAX_HEADER_CHARS = 8192;
/** The V1 escrow program: the same address on devnet and mainnet. A buyer pins it and never takes it from an offer. */
export declare const RAP_ESCROW_PROGRAM_ID: PublicKey;
/** A Solana cluster's CAIP-2 id: `solana:` and the first 32 characters of its genesis hash. */
export declare function solanaCaip2(genesisHash: string): string;
/** The CAIP-2 id of a public cluster RAP names. */
export declare function caip2ForNetwork(network: SolanaPaymentNetwork): string;
/** The RAP network name of a CAIP-2 id, when it is one of the public clusters. */
export declare function networkForCaip2(caip2: string): SolanaPaymentNetwork | undefined;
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
/**
 * A metered offer as the `accepts[]` entry for RAP's escrow scheme. `amount`
 * is what the buyer locks: the most it can be charged. The price and the
 * least a lock may hold ride in `extra`; the estimate and anything long stay
 * in the 402's body, so the header stays small.
 */
export declare function rapEscrowRequirements(input: {
    offer: MeteredOffer;
    network: string;
    requestHash: string;
    maxTimeoutSeconds?: number;
    lockMemoDelegation?: boolean;
}): X402V2Requirements;
/** The value of `PAYMENT-REQUIRED`. */
export declare function encodePaymentRequired(input: {
    resource: X402V2Resource;
    accepts: X402V2Requirements[];
    error?: string;
}): string;
/** A `PAYMENT-REQUIRED` value read back, or undefined when it is not a version 2 one. */
export declare function decodePaymentRequired(value: string): X402V2PaymentRequired | undefined;
/** The value of `PAYMENT-RESPONSE`. */
export declare function encodePaymentResponse(response: X402V2SettleResponse): string;
/** A `PAYMENT-RESPONSE` value read back. */
export declare function decodePaymentResponse(value: string): X402V2SettleResponse | undefined;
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
export type RapEscrowPaymentRefusal = 'payment_malformed' | 'unsupported_x402_version' | 'unsupported_scheme' | 'network_mismatch' | 'asset_mismatch' | 'pay_to_mismatch';
export type RapEscrowPaymentRead = {
    ok: true;
    payment: MeteredPaymentHeader;
    payload: RapEscrowPayload;
    accepted: X402V2Requirements;
} | {
    ok: false;
    reason: RapEscrowPaymentRefusal;
    message: string;
};
/**
 * Provider side: a `PAYMENT-SIGNATURE` value as a RAP escrow payment.
 *
 * `offered` is what this provider offers now. The envelope's `accepted` must
 * name the same scheme, network, asset and wallet, or the payment is refused
 * before any account is read. `accepted.amount` is never used for money: the
 * lock on chain says what was locked.
 */
export declare function readRapEscrowPayment(value: string, offered: Pick<X402V2Requirements, 'network' | 'asset' | 'payTo'>): RapEscrowPaymentRead;
/** The part of a `Connection` the scheme uses. */
export interface RapEscrowSchemeConnection {
    getGenesisHash(): Promise<string>;
    getAccountInfo(address: PublicKey, commitment?: Commitment): Promise<{
        owner: PublicKey;
    } | null>;
    getLatestBlockhash(commitment?: Commitment): Promise<{
        blockhash: string;
        lastValidBlockHeight: number;
    }>;
    sendRawTransaction(raw: Buffer | Uint8Array): Promise<string>;
    confirmTransaction(strategy: {
        signature: string;
        blockhash: string;
        lastValidBlockHeight: number;
    }, commitment?: Commitment): Promise<{
        value: {
            err: unknown;
        };
    }>;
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
    createPaymentPayload(x402Version: number, requirements: X402V2Requirements, context?: unknown): Promise<{
        x402Version: number;
        payload: Record<string, unknown>;
    }>;
    /**
     * The US dollar tokens the escrow program takes, for the standard client's own spend cap (a dollar a payment unless
     * the buyer sets another). AUDD is not a dollar token: a buyer who pays in it names it in the client's `allowedAssets`.
     */
    findDefaultAsset(asset: string, network: string): {
        asset: string;
        decimals: number;
        symbol: string;
    } | undefined;
    /** Every lock this scheme made, newest last. A lock the provider never used can be refunded by the payer after its refund window. */
    locks(): readonly RapEscrowLock[];
}
/** A US dollar token of the escrow program on a public cluster, by mint and CAIP-2 id. */
export declare function rapEscrowDollarAsset(asset: string, network: string): {
    asset: string;
    decimals: number;
    symbol: string;
} | undefined;
/** A scheme signer for a keypair held in memory, as a server-side agent has. It signs messages, so any provider can be paid. */
export declare function keypairSchemeSigner(keypair: Keypair): RapEscrowSchemeSigner;
/** Why the scheme would not pay an offer. Thrown before any transaction is signed. */
export declare class RapEscrowOfferRefused extends Error {
    readonly reason: string;
    constructor(reason: string, message: string);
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
export declare function rapEscrowScheme(options: RapEscrowSchemeOptions): RapEscrowScheme;
