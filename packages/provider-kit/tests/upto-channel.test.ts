import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { address, createNoopSigner, getBase58Decoder } from "@solana/kit";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { channelTreasuryOwner, distributeInstruction, PAYMENT_CHANNELS_PROGRAM, readChannelAccount, reclaimInstruction, settleAndSealInstructions, voucherMessage, voucherSigner } from "../src/upto-channel.js";

/**
 * The reference builders, from the pinned `@x402/svm`. They are not part of
 * its public entry points, so they are read from its internal files by name:
 * a new version of the package moves them, and these tests then say so.
 */
const esm = dirname(fileURLToPath(import.meta.resolve("@x402/svm")));
const load = async (file: string) => {
  try {
    return (await import(pathToFileURL(join(esm, file)).href)) as Record<string, (...args: never[]) => unknown>;
  } catch {
    throw new Error(`@x402/svm no longer has ${file}: the pinned version changed, so check src/upto-channel.ts against the new package before changing the pin`);
  }
};
const reference = await load("chunk-UQIUR2C2.mjs");
const referenceAccounts = await load("chunk-WPZO43FN.mjs");

type KitInstruction = { programAddress: string; accounts: { address: string; role: number }[]; data: Uint8Array };
/** A web3.js instruction in the shape the reference returns: role 0 read, 1 write, 2 read and sign, 3 write and sign. */
const shape = (ix: TransactionInstruction) => ({
  programAddress: ix.programId.toBase58(),
  accounts: ix.keys.map((k) => ({ address: k.pubkey.toBase58(), role: (k.isSigner ? 2 : 0) + (k.isWritable ? 1 : 0) })),
  data: Buffer.from(ix.data).toString("hex"),
});
const shapeKit = (ix: KitInstruction) => ({ programAddress: ix.programAddress, accounts: ix.accounts.map((a) => ({ address: a.address, role: a.role })), data: Buffer.from(ix.data).toString("hex") });

const USDC = new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const wallet = Keypair.generate();
const channel = Keypair.generate().publicKey;
const buyer = Keypair.generate().publicKey;

test("the voucher message is the reference's, and a derived voucher key signs what the reference accepts", async () => {
  const mine = voucherMessage(channel, 4_000n, 1_800_000_000n);
  const theirs = reference.encodeVoucherMessageBytes!({ channelId: channel.toBase58(), cumulativeAmount: 4_000n, expiresAt: 1_800_000_000n } as never) as Uint8Array;
  assert.equal(mine.toString("hex"), Buffer.from(theirs).toString("hex"));

  const signer = voucherSigner(wallet.secretKey, "request-a");
  assert.equal(signer.publicKey.equals(voucherSigner(wallet.secretKey, "request-a").publicKey), true, "the same wallet and request give the same voucher key");
  assert.equal(signer.publicKey.equals(wallet.publicKey), false);
  assert.equal(signer.publicKey.equals(voucherSigner(wallet.secretKey, "request-b").publicKey), false, "another request, another key");
  assert.equal(signer.publicKey.equals(voucherSigner(Keypair.generate().secretKey, "request-a").publicKey), false);
  const ok = await (reference.verifyVoucherSignature as unknown as (a: unknown) => Promise<boolean>)({ message: theirs, signatureBase58: getBase58Decoder().decode(signer.sign(mine)), signerBase58: signer.publicKey.toBase58() });
  assert.equal(ok, true);
});

test("settle_and_seal, with and without a voucher, is the reference's bytes and accounts", () => {
  const signer = voucherSigner(wallet.secretKey, "request-a");
  const signature = signer.sign(voucherMessage(channel, 4_000n, 1_800_000_000n));
  const theirs = (signatureBase58: string | undefined) => (reference.buildSettleAndSealInstructions as unknown as (a: unknown) => KitInstruction[])({
    channelId: channel.toBase58(),
    payeeSigner: createNoopSigner(address(wallet.publicKey.toBase58())),
    voucher: signatureBase58 ? { authorizedSigner: signer.publicKey.toBase58(), cumulativeAmount: 4_000n, expiresAt: 1_800_000_000n, signatureBase58 } : undefined,
  });
  const encode58 = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);
  const withVoucher = settleAndSealInstructions({ channel, payee: wallet.publicKey, voucher: { signer: signer.publicKey, cumulativeAmount: 4_000n, expiresAt: 1_800_000_000n, signature } });
  assert.deepEqual(withVoucher.map(shape), theirs(encode58(signature)).map(shapeKit));
  assert.equal(withVoucher.length, 2);
  const zero = settleAndSealInstructions({ channel, payee: wallet.publicKey });
  assert.deepEqual(zero.map(shape), theirs(undefined).map(shapeKit));
  assert.equal(zero.length, 1);
});

test("distribute is the reference's bytes and accounts, on devnet and mainnet", async () => {
  for (const [network, caip2] of [["solana-devnet", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"], ["solana-mainnet-beta", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]] as const) {
    const mine = distributeInstruction({ channel, payer: buyer, payee: wallet.publicKey, rentPayer: wallet.publicKey, mint: USDC, tokenProgram: TOKEN_PROGRAM, treasuryOwner: channelTreasuryOwner(network), recipients: [{ recipient: wallet.publicKey, bps: 10_000 }] });
    const theirs = await (reference.buildDistributeInstruction as unknown as (a: unknown) => Promise<KitInstruction>)({
      channelId: channel.toBase58(), mint: USDC.toBase58(), network: caip2, payee: wallet.publicKey.toBase58(), payer: buyer.toBase58(), rentPayer: wallet.publicKey.toBase58(),
      splits: [{ recipient: wallet.publicKey.toBase58(), bps: 10_000 }], tokenProgram: TOKEN_PROGRAM.toBase58(),
    });
    assert.deepEqual(shape(mine), shapeKit(theirs), network);
  }
  assert.equal(PAYMENT_CHANNELS_PROGRAM.toBase58(), reference.PAYMENT_CHANNELS_PROGRAM_ID as unknown as string);
  assert.throws(() => distributeInstruction({ channel, payer: buyer, payee: wallet.publicKey, rentPayer: wallet.publicKey, mint: USDC, tokenProgram: TOKEN_PROGRAM, treasuryOwner: channelTreasuryOwner("solana-devnet"), recipients: [{ recipient: wallet.publicKey, bps: 10_001 }] }));
});

test("reclaim is the reference's bytes and accounts", () => {
  const theirs = (reference.buildReclaimInstruction as unknown as (a: unknown) => KitInstruction)({ channelId: channel.toBase58(), rentPayer: wallet.publicKey.toBase58() });
  assert.deepEqual(shape(reclaimInstruction(channel, wallet.publicKey)), shapeKit(theirs));
});

test("a channel account reads the way the reference decodes it", () => {
  const bytes = Buffer.alloc(256);
  bytes[0] = 1; bytes[1] = 1; bytes[2] = 254; bytes[3] = 0;
  bytes.writeBigUInt64LE(77n, 4);
  bytes.writeBigUInt64LE(10_000n, 12);
  bytes.writeBigUInt64LE(4_000n, 20);
  bytes.writeUInt32LE(900, 52);
  const keys = [buyer, wallet.publicKey, voucherSigner(wallet.secretKey, "request-a").publicKey, USDC, wallet.publicKey];
  keys.forEach((k, i) => k.toBuffer().copy(bytes, 88 + 32 * i));
  bytes.writeBigUInt64LE(123_456n, 248);
  const theirs = (referenceAccounts.getChannelDecoder as unknown as () => { decode(b: Uint8Array): Record<string, unknown> })().decode(bytes);
  const mine = readChannelAccount(bytes)!;
  assert.deepEqual(
    { status: mine.status, deposit: mine.deposit, settled: mine.settled, payer: mine.payer.toBase58(), payee: mine.payee.toBase58(), authorizedSigner: mine.authorizedSigner.toBase58(), mint: mine.mint.toBase58(), rentPayer: mine.rentPayer.toBase58(), openSlot: mine.openSlot },
    { status: theirs.status, deposit: theirs.deposit, settled: (theirs.settlement as { settled: bigint }).settled, payer: theirs.payer, payee: theirs.payee, authorizedSigner: theirs.authorizedSigner, mint: theirs.mint, rentPayer: theirs.rentPayer, openSlot: theirs.openSlot },
  );
  assert.equal(readChannelAccount(bytes.subarray(0, 200)), undefined);
  bytes[0] = 2;
  assert.equal(readChannelAccount(bytes), undefined);
});
