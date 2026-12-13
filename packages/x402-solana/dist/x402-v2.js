"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RapEscrowOfferRefused = exports.RAP_ESCROW_PROGRAM_ID = exports.X402_V2_MAX_HEADER_CHARS = exports.PAYMENT_RESPONSE_HEADER = exports.PAYMENT_SIGNATURE_HEADER = exports.PAYMENT_REQUIRED_HEADER = exports.RAP_ESCROW_SCHEME = exports.X402_V2 = void 0;
exports.solanaCaip2 = solanaCaip2;
exports.caip2ForNetwork = caip2ForNetwork;
exports.networkForCaip2 = networkForCaip2;
exports.rapEscrowRequirements = rapEscrowRequirements;
exports.encodePaymentRequired = encodePaymentRequired;
exports.decodePaymentRequired = decodePaymentRequired;
exports.encodePaymentResponse = encodePaymentResponse;
exports.decodePaymentResponse = decodePaymentResponse;
exports.readRapEscrowPayment = readRapEscrowPayment;
exports.rapEscrowDollarAsset = rapEscrowDollarAsset;
exports.keypairSchemeSigner = keypairSchemeSigner;
exports.rapEscrowScheme = rapEscrowScheme;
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
const node_crypto_1 = require("node:crypto");
const web3_js_1 = require("@solana/web3.js");
const spl_token_1 = require("@solana/spl-token");
const ed25519_1 = require("./ed25519");
const escrow_readiness_1 = require("./escrow-readiness");
const payment_1 = require("./payment");
const session_auth_1 = require("./session-auth");
const token_escrow_1 = require("./token-escrow");
/** The x402 protocol version these envelopes carry. */
exports.X402_V2 = 2;
/** RAP's metered escrow as an x402 version 2 scheme. The one place the name is written. */
exports.RAP_ESCROW_SCHEME = 'rap-escrow';
exports.PAYMENT_REQUIRED_HEADER = 'payment-required';
exports.PAYMENT_SIGNATURE_HEADER = 'payment-signature';
exports.PAYMENT_RESPONSE_HEADER = 'payment-response';
/** The longest `PAYMENT-SIGNATURE` value read. A RAP payment is under 2 KB. */
exports.X402_V2_MAX_HEADER_CHARS = 8192;
/** The V1 escrow program: the same address on devnet and mainnet. A buyer pins it and never takes it from an offer. */
exports.RAP_ESCROW_PROGRAM_ID = new web3_js_1.PublicKey('DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu');
const GENESIS_HASH = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_32 = /^[0-9a-f]{32}$/;
const BASE_UNITS = /^(0|[1-9][0-9]{0,19})$/;
/** A Solana cluster's CAIP-2 id: `solana:` and the first 32 characters of its genesis hash. */
function solanaCaip2(genesisHash) {
    if (!GENESIS_HASH.test(genesisHash))
        throw new Error('genesis hash must be a base58 hash');
    return `solana:${genesisHash.slice(0, 32)}`;
}
/** The CAIP-2 id of a public cluster RAP names. */
function caip2ForNetwork(network) {
    return solanaCaip2(payment_1.SOLANA_GENESIS_HASHES[network]);
}
/** The RAP network name of a CAIP-2 id, when it is one of the public clusters. */
function networkForCaip2(caip2) {
    return Object.keys(payment_1.SOLANA_GENESIS_HASHES).find((network) => caip2ForNetwork(network) === caip2);
}
const toBase64 = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
function fromBase64(value) {
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(value))
        return undefined;
    try {
        return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
    }
    catch {
        return undefined;
    }
}
/**
 * A metered offer as the `accepts[]` entry for RAP's escrow scheme. `amount`
 * is what the buyer locks: the most it can be charged. The price and the
 * least a lock may hold ride in `extra`; the estimate and anything long stay
 * in the 402's body, so the header stays small.
 */
function rapEscrowRequirements(input) {
    if (!HEX_64.test(input.requestHash))
        throw new Error('requestHash must be the SHA-256 of the request body, 64 lowercase hex characters');
    const { offer } = input;
    return {
        scheme: exports.RAP_ESCROW_SCHEME,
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
function encodePaymentRequired(input) {
    const required = { x402Version: exports.X402_V2, ...(input.error ? { error: input.error } : {}), resource: input.resource, accepts: input.accepts };
    return toBase64(required);
}
/** A `PAYMENT-REQUIRED` value read back, or undefined when it is not a version 2 one. */
function decodePaymentRequired(value) {
    const parsed = fromBase64(value);
    if (!parsed || typeof parsed !== 'object' || parsed.x402Version !== exports.X402_V2 || !Array.isArray(parsed.accepts) || !parsed.resource || typeof parsed.resource.url !== 'string')
        return undefined;
    return parsed;
}
/** The value of `PAYMENT-RESPONSE`. */
function encodePaymentResponse(response) {
    return toBase64(response);
}
/** A `PAYMENT-RESPONSE` value read back. */
function decodePaymentResponse(value) {
    const parsed = fromBase64(value);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.success !== 'boolean' || typeof parsed.transaction !== 'string' || typeof parsed.network !== 'string')
        return undefined;
    return parsed;
}
const isText = (value) => typeof value === 'string' && value.length > 0;
/**
 * Provider side: a `PAYMENT-SIGNATURE` value as a RAP escrow payment.
 *
 * `offered` is what this provider offers now. The envelope's `accepted` must
 * name the same scheme, network, asset and wallet, or the payment is refused
 * before any account is read. `accepted.amount` is never used for money: the
 * lock on chain says what was locked.
 */
function readRapEscrowPayment(value, offered) {
    const malformed = (message) => ({ ok: false, reason: 'payment_malformed', message });
    if (value.length > exports.X402_V2_MAX_HEADER_CHARS)
        return malformed('The PAYMENT-SIGNATURE header is too long.');
    const envelope = fromBase64(value);
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope))
        return malformed('PAYMENT-SIGNATURE must be base64 of a JSON payment.');
    if (envelope.x402Version !== exports.X402_V2)
        return { ok: false, reason: 'unsupported_x402_version', message: 'PAYMENT-SIGNATURE carries x402 version 2 payments only.' };
    const { accepted, payload } = envelope;
    if (!accepted || typeof accepted !== 'object' || !payload || typeof payload !== 'object')
        return malformed('A payment names what it accepted and carries a payload.');
    if (accepted.scheme !== exports.RAP_ESCROW_SCHEME)
        return { ok: false, reason: 'unsupported_scheme', message: `This provider takes the ${exports.RAP_ESCROW_SCHEME} scheme through PAYMENT-SIGNATURE.` };
    if (accepted.network !== offered.network)
        return { ok: false, reason: 'network_mismatch', message: `This provider is paid on ${offered.network}.` };
    if (accepted.asset !== offered.asset)
        return { ok: false, reason: 'asset_mismatch', message: `This provider is paid in the token ${offered.asset}.` };
    if (accepted.payTo !== offered.payTo)
        return { ok: false, reason: 'pay_to_mismatch', message: 'The payment names another provider wallet.' };
    if (!isText(payload.escrow) || !isText(payload.payer) || !isText(payload.nonce) || !isText(payload.delegation) || !isText(payload.signature)) {
        return malformed('A RAP escrow payment names the escrow, the payer, the nonce, the delegation and the signature.');
    }
    if (!HEX_32.test(payload.nonce))
        return malformed('A RAP escrow payment names the 16-byte escrow nonce as 32 lowercase hex characters.');
    let escrow;
    let payer;
    try {
        escrow = new web3_js_1.PublicKey(payload.escrow);
        payer = new web3_js_1.PublicKey(payload.payer);
    }
    catch {
        return malformed('A RAP escrow payment names the payer and the escrow by address.');
    }
    return {
        ok: true,
        payment: { escrow, payer, nonce: Uint8Array.from(Buffer.from(payload.nonce, 'hex')) },
        payload: { escrow: payload.escrow, payer: payload.payer, nonce: payload.nonce, delegation: payload.delegation, signature: payload.signature },
        accepted: accepted,
    };
}
const DOLLAR_SYMBOLS = ['USDC', 'PYUSD', 'USDG'];
/** A US dollar token of the escrow program on a public cluster, by mint and CAIP-2 id. */
function rapEscrowDollarAsset(asset, network) {
    const cluster = networkForCaip2(network);
    const mints = cluster === 'solana-mainnet-beta' ? escrow_readiness_1.ESCROW_MAINNET_MINTS : cluster === 'solana-devnet' ? escrow_readiness_1.ESCROW_DEVNET_MINTS : [];
    const found = mints.find((m) => m.mint.toBase58() === asset);
    // The devnet entry is labelled "USDC (devnet)".
    const symbol = found ? DOLLAR_SYMBOLS.find((s) => found.symbol === s || found.symbol.startsWith(`${s} `)) : undefined;
    const decimals = symbol ? (0, payment_1.directPaymentCurrency)(symbol)?.decimals : undefined;
    return symbol && decimals !== undefined ? { asset, decimals, symbol } : undefined;
}
/** A scheme signer for a keypair held in memory, as a server-side agent has. It signs messages, so any provider can be paid. */
function keypairSchemeSigner(keypair) {
    return {
        publicKey: keypair.publicKey,
        signTransaction: async (transaction) => {
            transaction.partialSign(keypair);
            return transaction;
        },
        signMessage: (message) => (0, ed25519_1.ed25519Sign)(keypair, message),
    };
}
/** Why the scheme would not pay an offer. Thrown before any transaction is signed. */
class RapEscrowOfferRefused extends Error {
    constructor(reason, message) {
        super(message);
        this.reason = reason;
        this.name = 'RapEscrowOfferRefused';
    }
}
exports.RapEscrowOfferRefused = RapEscrowOfferRefused;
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
function rapEscrowScheme(options) {
    const { connection, signer } = options;
    const now = options.now ?? Date.now;
    const made = [];
    const payloads = new Map();
    let genesis;
    if (options.maxLockBaseUnits <= 0n)
        throw new Error('maxLockBaseUnits must be positive');
    const refuse = (reason, message) => {
        throw new RapEscrowOfferRefused(reason, message);
    };
    async function createPaymentPayload(x402Version, requirements) {
        if (x402Version !== exports.X402_V2)
            refuse('unsupported_x402_version', 'RAP escrow is offered in x402 version 2 only.');
        if (requirements.scheme !== exports.RAP_ESCROW_SCHEME)
            refuse('unsupported_scheme', `This scheme pays ${exports.RAP_ESCROW_SCHEME} offers only.`);
        const genesisHash = await (genesis ?? (genesis = connection.getGenesisHash().catch((error) => {
            genesis = undefined;
            throw error;
        })));
        if (requirements.network !== solanaCaip2(genesisHash))
            refuse('network_mismatch', `The offer is on ${requirements.network}; this wallet's connection is on ${solanaCaip2(genesisHash)}.`);
        const mainnet = genesisHash === payment_1.SOLANA_GENESIS_HASHES['solana-mainnet-beta'];
        const publicCluster = mainnet || genesisHash === payment_1.SOLANA_GENESIS_HASHES['solana-devnet'];
        const extra = requirements.extra ?? {};
        // The program is pinned here. An offer that names another one could send the lock to a look-alike.
        const programId = publicCluster || !options.localProgramId ? exports.RAP_ESCROW_PROGRAM_ID : options.localProgramId;
        if (extra.escrowProgramId !== programId.toBase58())
            refuse('program_mismatch', 'The offer names an escrow program this buyer does not know. Nothing was locked.');
        let mint;
        let payTo;
        try {
            mint = new web3_js_1.PublicKey(requirements.asset);
            payTo = new web3_js_1.PublicKey(requirements.payTo);
        }
        catch {
            return refuse('offer_malformed', 'The offer must name the token and the provider wallet by address.');
        }
        const known = mainnet ? escrow_readiness_1.ESCROW_MAINNET_MINTS : [...escrow_readiness_1.ESCROW_MAINNET_MINTS, ...escrow_readiness_1.ESCROW_DEVNET_MINTS];
        const knownMint = known.find((m) => m.mint.equals(mint));
        if (!knownMint && (mainnet || !(options.extraMints ?? []).some((m) => m.equals(mint))))
            refuse('asset_not_allowed', `This buyer does not pay in the token ${mint.toBase58()}.`);
        if (!BASE_UNITS.test(requirements.amount) || !BASE_UNITS.test(String(extra.minimumLock)))
            refuse('offer_malformed', 'The offer must name the amount to lock and the minimum as whole base units.');
        const amount = BigInt(requirements.amount);
        if (amount <= 0n || amount > 0xffffffffffffffffn)
            refuse('offer_malformed', 'The amount to lock must be a positive 64-bit number.');
        if (amount < BigInt(String(extra.minimumLock)))
            refuse('offer_malformed', 'The offer asks for a lock below its own minimum.');
        if (amount > options.maxLockBaseUnits)
            refuse('over_buyer_limit', `The offer asks to lock ${amount} base units; this buyer locks at most ${options.maxLockBaseUnits} for one call.`);
        const requestHash = extra.requestHash;
        if (typeof requestHash !== 'string' || !HEX_64.test(requestHash))
            return refuse('offer_malformed', 'The offer must name the SHA-256 of the request it answers.');
        // The same call again presents the lock already made for it, while its delegation still has a minute to run.
        const key = `${payTo.toBase58()}:${mint.toBase58()}:${requestHash}`;
        const earlier = payloads.get(key);
        if (earlier && earlier.lock.amount >= BigInt(String(extra.minimumLock)) && earlier.lock.expiresAt - 60 > Math.floor(now() / 1000) && (await connection.getAccountInfo(earlier.lock.escrow, 'confirmed')) !== null) {
            return { x402Version: exports.X402_V2, payload: { ...earlier.payload } };
        }
        let tokenProgram;
        if (knownMint)
            tokenProgram = knownMint.tokenProgram;
        else {
            const account = await connection.getAccountInfo(mint, 'confirmed');
            if (!account || (!account.owner.equals(spl_token_1.TOKEN_PROGRAM_ID) && !account.owner.equals(spl_token_1.TOKEN_2022_PROGRAM_ID)))
                return refuse('asset_not_allowed', 'The offered token is not an SPL token mint on this cluster.');
            tokenProgram = account.owner;
        }
        const payer = signer.publicKey;
        const nonce = Uint8Array.from((0, node_crypto_1.randomBytes)(16));
        const { escrow } = (0, token_escrow_1.tokenEscrowAddresses)({ programId, payer, nonce });
        const expiresAt = Math.floor(now() / 1000) + (options.delegationSeconds ?? 600);
        // A wallet that signs messages signs the request itself. One that cannot hands this one call to a fresh key, named in the lock's memo.
        const memoBound = !signer.signMessage;
        const callKey = memoBound ? web3_js_1.Keypair.generate() : undefined;
        const signRequest = callKey ? (message) => (0, ed25519_1.ed25519Sign)(callKey, message) : signer.signMessage;
        const delegation = { genesisHash, escrow: escrow.toBase58(), provider: payTo.toBase58(), sessionKey: (callKey?.publicKey ?? payer).toBase58(), expiresAt };
        if (memoBound && extra.lockMemoDelegation !== true)
            refuse('wallet_cannot_sign_messages', 'This provider needs the payer to sign a message, and this wallet signs transactions only. Nothing was locked.');
        const instructions = [
            (0, token_escrow_1.buildLockTokenEscrowInstruction)({
                programId,
                tokenProgram,
                payer,
                payee: payTo,
                mint,
                source: (0, token_escrow_1.treasuryTokenAccount)({ mint, tokenProgram }, payer),
                recipient: (0, token_escrow_1.treasuryTokenAccount)({ mint, tokenProgram }, payTo),
                amount,
                nonce,
                metered: true,
            }),
            ...(memoBound ? [(0, session_auth_1.sessionDelegationMemoInstruction)(delegation, payer)] : []),
        ];
        const latest = await connection.getLatestBlockhash('confirmed');
        const transaction = new web3_js_1.Transaction({ feePayer: payer, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }).add(...instructions);
        const signed = await signer.signTransaction(transaction);
        const lockSignature = await connection.sendRawTransaction(signed.serialize());
        const confirmed = await connection.confirmTransaction({ signature: lockSignature, ...latest }, 'confirmed');
        if (confirmed.value.err)
            throw new Error(`The lock transaction ${lockSignature} failed, so nothing was locked.`);
        const lock = { escrow, payTo, mint, tokenProgram, nonce, amount, lockSignature, requestHash, expiresAt };
        made.push(lock);
        const payload = {
            escrow: escrow.toBase58(),
            payer: payer.toBase58(),
            nonce: Buffer.from(nonce).toString('hex'),
            delegation: memoBound ? (0, session_auth_1.lockBoundDelegationHeaderValue)(delegation, lockSignature) : await (0, session_auth_1.sessionDelegationHeaderValue)(delegation, signer.signMessage),
            signature: await (0, session_auth_1.sessionSignatureHeaderValue)({ genesisHash, action: 'single', escrow: escrow.toBase58(), sequence: 0, bodyHash: requestHash }, signRequest),
        };
        payloads.set(key, { lock, payload });
        return { x402Version: exports.X402_V2, payload: { ...payload } };
    }
    return { scheme: exports.RAP_ESCROW_SCHEME, createPaymentPayload, findDefaultAsset: rapEscrowDollarAsset, locks: () => made.slice() };
}
