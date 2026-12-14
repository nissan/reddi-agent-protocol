/**
 * The Solana Foundation payment-channels program, as far as the standard x402
 * `upto` scheme needs it for a claim (#1479): the voucher a receiver signs for
 * the real cost of a call, the `settle_and_seal` and `distribute` instructions
 * that pay it out, and the channel account a claim is checked against.
 *
 * `@x402/svm` builds the same bytes, but keeps its builders in an internal
 * file and gives its facilitator no way to add an instruction to the claim.
 * The kit sends RAP's fee in the claim transaction itself, so it builds the
 * claim. `tests/upto-channel.test.ts` holds every encoder here byte for byte
 * against the pinned reference package.
 */
import { createHmac, createPrivateKey, sign as edSign } from "node:crypto";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";

export const PAYMENT_CHANNELS_PROGRAM = new PublicKey("CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX");
const ED25519_PROGRAM = new PublicKey("Ed25519SigVerify111111111111111111111111111");
const INSTRUCTIONS_SYSVAR = new PublicKey("Sysvar1nstructions1111111111111111111111111");
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Who owns the token accounts the channel program sweeps rounding dust and forfeited shares to. Not RAP's treasury. */
const CHANNEL_TREASURY_OWNER = {
  devnet: new PublicKey("4zTeC5mVqWLruDexgU2mV66p9t5vCA9JyiZqdGDUspap"),
  mainnet: new PublicKey(Uint8Array.from([176, 65, 217, 211, 55, 183, 33, 190, 87, 137, 78, 182, 156, 59, 104, 9, 165, 58, 14, 43, 106, 35, 153, 252, 125, 91, 126, 218, 140, 172, 137, 170])),
};
export const channelTreasuryOwner = (network: "solana-devnet" | "solana-mainnet-beta"): PublicKey => (network === "solana-devnet" ? CHANNEL_TREASURY_OWNER.devnet : CHANNEL_TREASURY_OWNER.mainnet);

const SETTLE_AND_SEAL = 4;
const DISTRIBUTE = 7;
const RECLAIM = 9;
/**
 * A channel's own rent comes back only once the chain is this many slots past
 * the slot it was opened at (about 10 minutes): the program keeps the address
 * taken until then so it can never hold a second channel.
 */
export const CHANNEL_OPEN_SLOT_WINDOW = 1_500n;
/** The length of a channel account, and where its fields sit. */
export const CHANNEL_ACCOUNT_BYTES = 256;
export const CHANNEL_STATUS_OPEN = 0;

/** What the receiver signs: the channel, the total it may claim, and until when (50 bytes). */
export function voucherMessage(channel: PublicKey, cumulativeAmount: bigint, expiresAt: bigint): Buffer {
  const out = Buffer.alloc(50);
  out[0] = 86;
  out[1] = 1;
  channel.toBuffer().copy(out, 2);
  out.writeBigUInt64LE(cumulativeAmount, 34);
  out.writeBigInt64LE(expiresAt, 42);
  return out;
}

/**
 * The key that signs vouchers for one of this provider's channels, derived
 * from the wallet key and a context so no second secret is kept and a stopped
 * provider can sign again after it starts. The kit's context is the request
 * the channel was offered for, so a channel opened for one request names a
 * signer that fits no other. A voucher alone moves nothing: the claim also
 * needs the wallet's own signature as the channel's payee.
 */
export function voucherSigner(walletSecretKey: Uint8Array, context: string): { publicKey: PublicKey; sign(message: Uint8Array): Buffer } {
  const seed = createHmac("sha256", Buffer.from(walletSecretKey.subarray(0, 32))).update(`reddi.provider-kit.x402-upto.voucher.v1|${context}`).digest();
  const keypair = Keypair.fromSeed(seed);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  return { publicKey: keypair.publicKey, sign: (message) => edSign(null, message, privateKey) };
}

/** The ed25519 program's check of one signature, with the key, signature and message carried in this instruction. */
export function ed25519VerifyInstruction(signer: PublicKey, signature: Uint8Array, message: Uint8Array): TransactionInstruction {
  if (signature.length !== 64) throw new Error("a voucher signature is 64 bytes");
  const publicKeyOffset = 16;
  const signatureOffset = publicKeyOffset + 32;
  const messageOffset = signatureOffset + 64;
  const here = 0xffff;
  const data = Buffer.alloc(messageOffset + message.length);
  data[0] = 1;
  data.writeUInt16LE(signatureOffset, 2);
  data.writeUInt16LE(here, 4);
  data.writeUInt16LE(publicKeyOffset, 6);
  data.writeUInt16LE(here, 8);
  data.writeUInt16LE(messageOffset, 10);
  data.writeUInt16LE(message.length, 12);
  data.writeUInt16LE(here, 14);
  signer.toBuffer().copy(data, publicKeyOffset);
  Buffer.from(signature).copy(data, signatureOffset);
  Buffer.from(message).copy(data, messageOffset);
  return new TransactionInstruction({ programId: ED25519_PROGRAM, keys: [], data });
}

export interface ChannelVoucher {
  signer: PublicKey;
  cumulativeAmount: bigint;
  expiresAt: bigint;
  signature: Uint8Array;
}

/**
 * Settles the channel at the voucher's amount and seals it, signed by the
 * channel's payee. With no voucher it seals at what is already settled, which
 * for a channel that was only opened is zero: the whole deposit goes back.
 */
export function settleAndSealInstructions(input: { channel: PublicKey; payee: PublicKey; voucher?: ChannelVoucher }): TransactionInstruction[] {
  const out: TransactionInstruction[] = [];
  if (input.voucher) out.push(ed25519VerifyInstruction(input.voucher.signer, input.voucher.signature, voucherMessage(input.channel, input.voucher.cumulativeAmount, input.voucher.expiresAt)));
  out.push(new TransactionInstruction({
    programId: PAYMENT_CHANNELS_PROGRAM,
    keys: [
      { pubkey: input.payee, isSigner: true, isWritable: false },
      { pubkey: input.channel, isSigner: false, isWritable: true },
      { pubkey: INSTRUCTIONS_SYSVAR, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([SETTLE_AND_SEAL, input.voucher ? 1 : 0]),
  }));
  return out;
}

const tokenAccountOf = (mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM)[0];

export interface ChannelRecipient {
  recipient: PublicKey;
  bps: number;
}

/** Pays the settled amount to the channel's recipients and the rest of the deposit back to the payer. Anyone may send it. */
export function distributeInstruction(input: {
  channel: PublicKey;
  payer: PublicKey;
  payee: PublicKey;
  rentPayer: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
  treasuryOwner: PublicKey;
  recipients: readonly ChannelRecipient[];
}): TransactionInstruction {
  const account = (owner: PublicKey) => tokenAccountOf(input.mint, owner, input.tokenProgram);
  const writable = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  const readonly = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from("event_authority")], PAYMENT_CHANNELS_PROGRAM);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(input.recipients.length);
  const entries = input.recipients.map((entry) => {
    if (!Number.isInteger(entry.bps) || entry.bps < 0 || entry.bps > 10_000) throw new Error("a share is 0 to 10000 basis points");
    const bps = Buffer.alloc(2);
    bps.writeUInt16LE(entry.bps);
    return Buffer.concat([entry.recipient.toBuffer(), bps]);
  });
  return new TransactionInstruction({
    programId: PAYMENT_CHANNELS_PROGRAM,
    keys: [
      writable(input.channel),
      writable(input.payer),
      writable(input.rentPayer),
      writable(account(input.channel)),
      writable(account(input.payer)),
      writable(account(input.payee)),
      writable(account(input.treasuryOwner)),
      readonly(input.mint),
      readonly(input.tokenProgram),
      readonly(eventAuthority),
      readonly(PAYMENT_CHANNELS_PROGRAM),
      ...input.recipients.map((entry) => writable(account(entry.recipient))),
    ],
    data: Buffer.concat([Buffer.from([DISTRIBUTE]), count, ...entries]),
  });
}

/**
 * Gives a paid-out channel's rent back to whoever paid it at open. Anyone may
 * send it, it needs no signature, and the program refuses it until the open
 * slot window has passed.
 */
export function reclaimInstruction(channel: PublicKey, rentPayer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: PAYMENT_CHANNELS_PROGRAM,
    keys: [
      { pubkey: channel, isSigner: false, isWritable: true },
      { pubkey: rentPayer, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([RECLAIM]),
  });
}

/** A channel account, as the program keeps it. */
export interface ChannelAccount {
  status: number;
  deposit: bigint;
  settled: bigint;
  payer: PublicKey;
  payee: PublicKey;
  authorizedSigner: PublicKey;
  mint: PublicKey;
  rentPayer: PublicKey;
  openSlot: bigint;
}

/** Reads a channel account's bytes. Undefined when they are not a channel. */
export function readChannelAccount(data: Uint8Array): ChannelAccount | undefined {
  if (data.length < CHANNEL_ACCOUNT_BYTES || data[0] !== 1) return undefined;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const key = (offset: number) => new PublicKey(bytes.subarray(offset, offset + 32));
  return {
    status: bytes[3]!,
    deposit: bytes.readBigUInt64LE(12),
    settled: bytes.readBigUInt64LE(20),
    payer: key(88),
    payee: key(120),
    authorizedSigner: key(152),
    mint: key(184),
    rentPayer: key(216),
    openSlot: bytes.readBigUInt64LE(248),
  };
}
