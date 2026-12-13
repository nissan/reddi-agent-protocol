import { pinLaunchRateClock } from "./launch-clock.js";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import { decodePaymentRequired, decodePaymentResponse, ESCROW_PROTOCOL_TREASURY, MemoryNonceReplayStore, RAP_ESCROW_SCHEME, type X402V2Requirements } from "@redditech/x402-solana";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { createProviderHandler, providerMetadata, PROVIDER_RECEIPT_HEADER } from "../src/handler.js";
import { parseProviderConfig, type ProviderConfigFile } from "../src/config.js";
import type { ExactSettled, ExactVerdict } from "../src/exact.js";
import { CHANNEL_ACCOUNT_BYTES, CHANNEL_OPEN_SLOT_WINDOW, PAYMENT_CHANNELS_PROGRAM, voucherMessage, voucherSigner } from "../src/upto-channel.js";
import { FileUptoJournal, MemoryUptoJournal, UPTO_RAIL, UPTO_SCHEME, UPTO_WITHDRAW_DELAY_SECONDS, uptoBucket, type UptoChannelRecord, type UptoDesk, type UptoJournal, type UptoPaymentPayload } from "../src/upto.js";
import { UpstreamError, type Upstream } from "../src/upstream.js";
import { createMediaDesk } from "../src/media.js";
import { ata, buyer, config, configFile, CURRENT_SLOT, fakeChain, provider, TOKEN_PROGRAM, USDC, type FakeChain } from "./helpers.js";

pinLaunchRateClock();

const DEVNET_CAIP2 = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const OPEN_TX = "4".repeat(88);
const ED25519 = "Ed25519SigVerify111111111111111111111111111";
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signMessage = (message: Uint8Array) => edSign(null, message, privateKey);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BODY = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(400) }] });
/** Another request of the same length, so of the same price. */
const OTHER_BODY = JSON.stringify({ messages: [{ role: "user", content: "y".repeat(400) }] });
const UPTO_ON: Partial<ProviderConfigFile> = { payments: { upto: { enabled: true } } };

interface ChannelFields { payer?: PublicKey; payee?: PublicKey; rentPayer?: PublicKey; signer: PublicKey; deposit: bigint; openSlot: bigint; status?: number; mint?: PublicKey }
/** A channel account as the payment-channels program lays it out. */
function channelBytes(f: ChannelFields): Uint8Array {
  const data = Buffer.alloc(CHANNEL_ACCOUNT_BYTES);
  data.writeUInt8(1, 0);
  data.writeUInt8(1, 1);
  data.writeUInt8(255, 2);
  data.writeUInt8(f.status ?? 0, 3);
  data.writeBigUInt64LE(f.deposit, 12);
  data.writeUInt32LE(UPTO_WITHDRAW_DELAY_SECONDS, 52);
  (f.payer ?? buyer).toBuffer().copy(data, 88);
  (f.payee ?? provider.publicKey).toBuffer().copy(data, 120);
  f.signer.toBuffer().copy(data, 152);
  (f.mint ?? USDC).toBuffer().copy(data, 184);
  (f.rentPayer ?? provider.publicKey).toBuffer().copy(data, 216);
  data.writeBigUInt64LE(f.openSlot, 248);
  return data;
}
const channelAccount = (f: ChannelFields) => ({ owner: PAYMENT_CHANNELS_PROGRAM, data: channelBytes(f), lamports: 2_700_000n, executable: false });

/**
 * A desk that makes the real voucher keys, and stands in for the reference
 * facilitator: it records what it was asked, and an open it accepts puts the
 * channel on the fake chain as the program would.
 */
function fakeDesk(chain: FakeChain, over: { verify?: ExactVerdict; open?: ExactSettled | Error; channel?: Partial<ChannelFields> } = {}) {
  const desk: UptoDesk & { events: string[]; opened: { payment: UptoPaymentPayload; requirements: X402V2Requirements }[]; next: typeof over } = {
    events: [],
    opened: [],
    next: over,
    terms: () => ({ feePayer: provider.publicKey.toBase58(), transactionVersions: [0, 1] }),
    voucherKey(bodyHash, bucket) {
      const key = voucherSigner(provider.secretKey, `${bodyHash}|${bucket}`);
      return { address: key.publicKey.toBase58(), sign: (message) => key.sign(message) };
    },
    async verify(payment) {
      desk.events.push("verify");
      return desk.next.verify ?? { ok: true, payer: String(payment.payload.from) };
    },
    async open(payment, requirements) {
      desk.events.push("open");
      desk.opened.push({ payment, requirements });
      if (desk.next.open instanceof Error) throw desk.next.open;
      if (desk.next.open) return desk.next.open;
      const p = payment.payload as { channelId: string; from: string; authorizedSigner: string; maxAmount: string; openSlot: string };
      chain.accounts.set(p.channelId, channelAccount({ payer: new PublicKey(p.from), signer: new PublicKey(p.authorizedSigner), deposit: BigInt(p.maxAmount), openSlot: BigInt(p.openSlot), ...desk.next.channel }));
      return { ok: true, transaction: OPEN_TX, payer: p.from };
    },
  };
  return desk;
}

/** Makes the fake chain do what a landed close does: the channel is sealed, so a second close is refused. */
function sealOnClose(chain: FakeChain): void {
  const send = chain.sendSigned;
  chain.sendSigned = async (signed) => {
    const signature = await send(signed);
    for (const ix of chain.signed.get(signed.signature) ?? []) {
      if (!ix.programId.equals(PAYMENT_CHANNELS_PROGRAM) || ix.data[0] !== 4) continue;
      const account = chain.accounts.get(ix.keys[1]!.pubkey.toBase58());
      if (account) account.data[3] = 2;
    }
    return signature;
  };
}

function setup(options: { chain?: FakeChain; file?: Partial<ProviderConfigFile>; desk?: Parameters<typeof fakeDesk>[1]; noDesk?: boolean; journal?: UptoJournal; upstreamError?: Error; upstream?: Upstream; replies?: string[]; usage?: { prompt_tokens: number; completion_tokens: number } } = {}) {
  const chain = options.chain ?? fakeChain(null);
  sealOnClose(chain);
  const desk = fakeDesk(chain, options.desk);
  const clock = { now: NOW };
  const upstream: Upstream & { calls: number } = {
    calls: 0,
    async createChatCompletion() {
      upstream.calls += 1;
      desk.events.push("model");
      if (options.upstreamError) throw options.upstreamError;
      return { id: "c1", choices: [{ message: { role: "assistant", content: options.replies?.shift() ?? "hello" } }], usage: options.usage ?? { prompt_tokens: 120, completion_tokens: 33 } };
    },
  };
  const journal = options.journal ?? new MemoryUptoJournal();
  const logs: Record<string, unknown>[] = [];
  const handler = createProviderHandler(config(options.file ?? UPTO_ON), { chain, upstream: options.upstream ?? upstream, replayStore: new MemoryNonceReplayStore(), ...(options.noDesk ? {} : { upto: desk }), uptoJournal: journal, signMessage, now: () => new Date(clock.now), log: (event) => logs.push(event) });
  const call = (headers: Record<string, string> = {}, body = BODY) => handler(new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  return { chain, upstream, call, desk, journal, handler, clock, logs };
}

type Call = ReturnType<typeof setup>["call"];

async function accepts(call: Call, body = BODY): Promise<X402V2Requirements[]> {
  const response = await call({}, body);
  assert.equal(response.status, 402);
  return decodePaymentRequired(response.headers.get("payment-required")!)!.accepts;
}

async function uptoOffer(call: Call, body = BODY): Promise<X402V2Requirements> {
  const offer = (await accepts(call, body)).find((entry) => entry.scheme === UPTO_SCHEME);
  assert.ok(offer, "an upto offer");
  return offer;
}

/** What the standard client sends after it built a channel open for the offer. The desk is a fake, so the open is a placeholder. */
function payment(accepted: X402V2Requirements, over: Record<string, unknown> = {}, channel = Keypair.generate().publicKey): { header: string; channel: string } {
  const extra = accepted.extra as { receiverAuthorizer: string };
  const payload = { channelId: channel.toBase58(), deposit: accepted.amount, expiresAt: Math.floor(NOW / 1000) + accepted.maxTimeoutSeconds, from: buyer.toBase58(), maxAmount: accepted.amount, nonce: "1", openSlot: (CURRENT_SLOT - 5n).toString(), openTransaction: "AAAA", authorizedSigner: extra.receiverAuthorizer, validAfter: 0, ...over };
  return { header: Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "http://localhost:8787/v1/chat/completions" }, accepted, payload })).toString("base64"), channel: channel.toBase58() };
}

const pay = (call: Call, header: string, body = BODY) => call({ "payment-signature": header }, body);
const statusOf = async (journal: UptoJournal, channel: string) => (await journal.unfinished()).find((entry) => entry.channel === channel)?.status;
const isSettle = (ix: TransactionInstruction) => ix.programId.equals(PAYMENT_CHANNELS_PROGRAM) && ix.data[0] === 4;
const isDistribute = (ix: TransactionInstruction) => ix.programId.equals(PAYMENT_CHANNELS_PROGRAM) && ix.data[0] === 7;
const isReclaim = (ix: TransactionInstruction) => ix.programId.equals(PAYMENT_CHANNELS_PROGRAM) && ix.data[0] === 9;
const isTransfer = (ix: TransactionInstruction) => ix.programId.equals(TOKEN_PROGRAM) && ix.data[0] === 12;

test("RAP-X402UPTO-BUILD-S1: a provider with upto on offers it after RAP escrow, with the request's ceiling and a voucher key made for the request", async () => {
  const { call, desk } = setup();
  const offered = await accepts(call);
  assert.deepEqual(offered.map((entry) => entry.scheme), [RAP_ESCROW_SCHEME, UPTO_SCHEME]);
  const upto = offered[1]!;
  // The most this request can cost: the least a RAP lock for it may hold.
  assert.equal(upto.amount, (offered[0]!.extra as { minimumLock: string }).minimumLock);
  assert.equal(upto.network, DEVNET_CAIP2);
  assert.equal(upto.asset, USDC.toBase58());
  assert.equal(upto.payTo, provider.publicKey.toBase58());
  const extra = upto.extra as Record<string, unknown>;
  assert.equal(extra.feePayer, provider.publicKey.toBase58());
  assert.equal(extra.withdrawDelay, UPTO_WITHDRAW_DELAY_SECONDS);
  assert.equal(extra.tokenProgram, TOKEN_PROGRAM.toBase58());
  assert.equal(extra.paymentFlow, "escrow");
  assert.equal(extra.receiverAuthorizer, desk.voucherKey(sha(BODY), uptoBucket(NOW)).address);
  // Another request is offered another key, and the wallet key itself never signs a voucher.
  assert.notEqual(((await uptoOffer(call, OTHER_BODY)).extra as { receiverAuthorizer: string }).receiverAuthorizer, extra.receiverAuthorizer);
  assert.notEqual(extra.receiverAuthorizer, provider.publicKey.toBase58());
  assert.deepEqual(extra.rap, { rail: "x402-upto", refundOfUnusedTokens: true, judge: false, rating: false });
  // Quoting opens nothing.
  assert.deepEqual(desk.events, []);
});

test("RAP-X402UPTO-BUILD-S1: a paid call opens the channel, runs the model, then claims the real cost with the RAP fee in the same transaction", async () => {
  const { call, desk, upstream, journal, chain } = setup();
  const offer = await uptoOffer(call);
  const { header, channel } = payment(offer);
  const response = await pay(call, header);
  assert.equal(response.status, 200);
  assert.deepEqual(desk.events, ["verify", "open", "model"]);
  assert.equal(upstream.calls, 1);
  // The open is held to this provider's own terms, not the buyer's copy of them.
  assert.deepEqual(desk.opened[0]!.requirements, offer);
  const body = (await response.json()) as { reddi: { payment: Record<string, unknown> } };
  const settle = decodePaymentResponse(response.headers.get("payment-response")!)!;
  const charged = BigInt(settle.amount!);
  const ceiling = BigInt(offer.amount);
  assert.ok(charged > 0n && charged < ceiling, `charged ${charged} of ${ceiling}`);
  const fee = (charged * 250n) / 10_000n;
  assert.ok(fee > 0n);

  // One transaction, signed once: voucher check, seal, payout, fee.
  assert.equal(chain.sent.length, 1);
  const claim = chain.sent[0]!;
  assert.deepEqual(claim.map((ix) => (ix.programId.toBase58() === ED25519 ? "voucher" : isSettle(ix) ? "settle" : isDistribute(ix) ? "distribute" : isTransfer(ix) ? "fee" : "other")), ["voucher", "settle", "distribute", "fee"]);
  // The voucher is for the cost, not the ceiling, signed by the key the channel was opened with.
  const voucher = Buffer.from(claim[0]!.data);
  const key = desk.voucherKey(sha(BODY), uptoBucket(NOW));
  assert.ok(voucher.includes(new PublicKey(key.address).toBuffer()));
  assert.ok(voucher.includes(Buffer.from(voucherMessage(new PublicKey(channel), charged, BigInt(Math.floor(NOW / 1000) + offer.maxTimeoutSeconds)))));
  assert.equal(claim[1]!.keys[1]!.pubkey.toBase58(), channel);
  // The fee leaves the provider's own token account for the treasury's.
  const transfer = claim[3]!;
  assert.equal(transfer.keys[0]!.pubkey.toBase58(), ata(provider.publicKey).toBase58());
  assert.equal(transfer.keys[2]!.pubkey.toBase58(), ata(ESCROW_PROTOCOL_TREASURY).toBase58());
  assert.equal(Buffer.from(transfer.data).readBigUInt64LE(1), fee);

  const claimTx = [...chain.landed][0]!;
  assert.equal(settle.success, true);
  assert.equal(settle.transaction, claimTx);
  assert.equal(settle.payer, buyer.toBase58());
  assert.deepEqual(settle.extra, { settlement: "direct", rail: UPTO_RAIL, fee: fee.toString(), refunded: (ceiling - charged).toString(), openTransaction: OPEN_TX });
  assert.equal(body.reddi.payment.rail, "x402-upto");
  assert.equal(body.reddi.payment.settled, true);
  assert.equal(body.reddi.payment.transaction, claimTx);
  assert.equal(body.reddi.payment.channel, channel);
  assert.equal(body.reddi.payment.refundOfUnusedTokens, true);
  const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as { receipt: { payment: Record<string, unknown>; requestHash: string } };
  const verified = verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58() });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(signed.receipt.requestHash, sha(BODY));
  assert.deepEqual(signed.receipt.payment, { network: "solana-devnet", txSignature: claimTx, currency: "USDC", mint: USDC.toBase58(), amount: charged.toString(), fee: { amount: fee.toString(), treasury: ESCROW_PROTOCOL_TREASURY.toBase58() }, payer: buyer.toBase58(), settlement: "direct" });
  // Paid; only the rent is still out.
  assert.equal(await statusOf(journal, channel), "claimed");
});

test("RAP-X402UPTO-BUILD-S1: a model that reports more than the ceiling is paid the ceiling and no more", async () => {
  const { call, chain } = setup({ usage: { prompt_tokens: 5_000_000, completion_tokens: 5_000_000 } });
  const offer = await uptoOffer(call);
  const response = await pay(call, payment(offer).header);
  assert.equal(response.status, 200);
  assert.equal(decodePaymentResponse(response.headers.get("payment-response")!)!.amount, offer.amount);
  assert.equal((decodePaymentResponse(response.headers.get("payment-response")!)!.extra as { refunded: string }).refunded, "0");
  assert.equal(chain.sent.length, 1);
});

test("RAP-X402UPTO-BUILD-S2: a channel opened for one request does not pay another", async () => {
  const { call, desk, upstream, chain } = setup();
  const offer = await uptoOffer(call);
  const response = await pay(call, payment(offer).header, OTHER_BODY);
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "offer_unknown");
  assert.deepEqual(desk.events, []);
  assert.equal(upstream.calls, 0);
  assert.equal(chain.sent.length, 0);
});

test("RAP-X402UPTO-BUILD-S2: one channel buys one call, and an offer older than its window is refused", async () => {
  const { call, desk, upstream, clock } = setup();
  const offer = await uptoOffer(call);
  const { header } = payment(offer);
  assert.equal((await pay(call, header)).status, 200);
  const again = await pay(call, header);
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { error: { code: string } }).error.code, "channel_spent");
  assert.equal(upstream.calls, 1);
  assert.deepEqual(desk.events, ["verify", "open", "model"]);
  // A fresh channel for the same old offer, minutes later: the key is no longer one this provider answers to.
  clock.now += 4 * 60_000;
  const late = await pay(call, payment(offer).header);
  assert.equal(late.status, 402);
  assert.equal(((await late.json()) as { error: { code: string } }).error.code, "offer_unknown");
});

test("RAP-X402UPTO-BUILD-S2: payments that name other terms, a voucher or a step of their own are refused before anything is sent", async () => {
  const { call, desk, chain } = setup();
  const offer = await uptoOffer(call);
  const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
  assert.equal(await code(await pay(call, payment({ ...offer, amount: "1" }).header)), "amount_mismatch");
  assert.equal(await code(await pay(call, payment(offer, { maxAmount: "1" }).header)), "amount_mismatch");
  assert.equal(await code(await pay(call, payment({ ...offer, payTo: buyer.toBase58() }).header)), "pay_to_mismatch");
  assert.equal(await code(await pay(call, payment({ ...offer, asset: provider.publicKey.toBase58() }).header)), "asset_mismatch");
  assert.equal(await code(await pay(call, payment({ ...offer, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }).header)), "network_mismatch");
  assert.equal(await code(await pay(call, payment(offer, { voucherSignature: "AAAA" }).header)), "payment_malformed");
  assert.equal(await code(await pay(call, payment(offer, { type: "claim" }).header)), "payment_malformed");
  assert.equal(await code(await pay(call, payment(offer, { authorizedSigner: provider.publicKey.toBase58() }).header)), "offer_unknown");
  // A channel that would run out before the model's longest answer.
  assert.equal(await code(await pay(call, payment(offer, { expiresAt: Math.floor(NOW / 1000) + 30 }).header)), "offer_expired");
  // Mixed with RAP's own headers.
  assert.equal((await call({ "payment-signature": payment(offer).header, "x402-payment": "{}" })).status, 400);
  assert.deepEqual(desk.events, []);
  assert.equal(chain.sent.length, 0);
});

test("RAP-X402UPTO-BUILD-S2: an open the reference check refuses is not sent, and one that fails leaves nothing behind", async () => {
  const refused = setup({ desk: { verify: { ok: false, reason: "invalid_upto_open" } } });
  const first = await pay(refused.call, payment(await uptoOffer(refused.call)).header);
  assert.equal(first.status, 402);
  assert.equal(((await first.json()) as { error: { code: string } }).error.code, "payment_invalid");
  assert.deepEqual(refused.desk.events, ["verify"]);
  assert.deepEqual(await refused.journal.unfinished(), []);

  const failed = setup({ desk: { open: { ok: false, reason: "transaction_simulation_failed", landed: false, sent: false } } });
  const second = await pay(failed.call, payment(await uptoOffer(failed.call)).header);
  assert.equal(second.status, 402);
  assert.equal(((await second.json()) as { error: { code: string } }).error.code, "payment_failed");
  assert.equal(failed.upstream.calls, 0);
  assert.deepEqual(await failed.journal.unfinished(), []);
});

test("RAP-X402UPTO-BUILD-S2: an open not seen to land does not run the model, and is closed at zero later if it landed", async () => {
  const { call, upstream, journal, chain, handler, desk } = setup({ desk: { open: { ok: false, reason: "settlement_pending", landed: "unknown", sent: true, transaction: OPEN_TX } } });
  const offer = await uptoOffer(call);
  const { header, channel } = payment(offer);
  const response = await pay(call, header);
  assert.equal(response.status, 502);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "payment_unconfirmed");
  assert.equal(upstream.calls, 0);
  assert.equal(await statusOf(journal, channel), "opening");
  // Not on chain yet: left for a few minutes.
  assert.deepEqual(await handler.sweepUpto(), [{ channel, status: "pending" }]);
  // It landed after all.
  chain.accounts.set(channel, channelAccount({ signer: new PublicKey(desk.voucherKey(sha(BODY), uptoBucket(NOW)).address), deposit: BigInt(offer.amount), openSlot: CURRENT_SLOT - 5n }));
  assert.deepEqual(await handler.sweepUpto(), [{ channel, status: "returned" }]);
  assert.deepEqual(chain.sent[0]!.map((ix) => (isSettle(ix) ? "settle" : isDistribute(ix) ? "distribute" : "other")), ["settle", "distribute"]);
});

test("RAP-X402UPTO-BUILD-S3: when the model fails, the channel is closed at zero: no voucher, no fee, the whole deposit back", async () => {
  const { call, chain, journal, logs } = setup({ upstreamError: new UpstreamError("down") });
  const offer = await uptoOffer(call);
  const { header, channel } = payment(offer);
  const response = await pay(call, header);
  assert.equal(response.status, 502);
  const body = (await response.json()) as { error: { code: string }; charged: boolean; returnTransaction: string };
  assert.equal(body.error.code, "model_unavailable");
  assert.equal(body.charged, false);
  assert.equal(chain.sent.length, 1);
  const close = chain.sent[0]!;
  assert.deepEqual(close.map((ix) => (isSettle(ix) ? "settle" : isDistribute(ix) ? "distribute" : "other")), ["settle", "distribute"]);
  // Sealed with no voucher.
  assert.deepEqual([...close[0]!.data], [4, 0]);
  assert.equal(body.returnTransaction, [...chain.landed][0]);
  const settle = decodePaymentResponse(response.headers.get("payment-response")!)!;
  assert.equal(settle.success, false);
  assert.equal(await statusOf(journal, channel), "returned");
  assert.ok(logs.some((entry) => entry.event === "upto_returned" && entry.deposit === offer.amount));
  assert.equal(response.headers.get(PROVIDER_RECEIPT_HEADER), null);
});

test("RAP-X402UPTO-BUILD-S3: an answer is delivered even when the claim is not seen to land, and the claim is finished later for the same amount", async () => {
  const chain = fakeChain(null);
  chain.failSend = true;
  chain.statusUnknown = true;
  const { call, journal, handler, logs } = setup({ chain });
  const offer = await uptoOffer(call);
  const { header, channel } = payment(offer);
  const response = await pay(call, header);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { choices: unknown[]; reddi: { payment: { settled: boolean; charged: string } } };
  assert.equal(body.choices.length, 1);
  assert.equal(body.reddi.payment.settled, false);
  assert.equal(decodePaymentResponse(response.headers.get("payment-response")!)!.errorReason, "settlement_pending");
  assert.equal(response.headers.get(PROVIDER_RECEIPT_HEADER), null);
  assert.ok(logs.some((entry) => entry.event === "upto_claim_pending" && entry.alert === true));
  const signedClaim = (await journal.unfinished()).find((entry) => entry.channel === channel)!;
  assert.equal(signedClaim.status, "claim_signed");
  // While nobody can say where it stands, it is not sent again.
  assert.deepEqual(await handler.sweepUpto(), [{ channel, status: "pending" }]);
  assert.equal(chain.sent.length, 0);
  // Known dead: the same amount and fee are claimed again.
  chain.failSend = false;
  chain.statusUnknown = false;
  assert.deepEqual(await handler.sweepUpto(), [{ channel, status: "claimed" }]);
  assert.equal(chain.sent.length, 1);
  assert.equal(Buffer.from(chain.sent[0]![3]!.data).readBigUInt64LE(1).toString(), signedClaim.fee);
  assert.equal(await statusOf(journal, channel), "claimed");
});

test("RAP-X402UPTO-BUILD-S3: a channel that is not what this provider recorded is not claimed", async () => {
  // The open landed with another payee seat than the provider wallet.
  const { call, chain, logs } = setup({ desk: { channel: { payee: buyer } } });
  const response = await pay(call, payment(await uptoOffer(call)).header);
  // The buyer still has its answer; nothing was signed or sent.
  assert.equal(response.status, 200);
  assert.equal(chain.signed.size, 0);
  assert.ok(logs.some((entry) => entry.event === "upto_claim_pending" && entry.reason === "channel_payee_mismatch"));
});

test("RAP-X402UPTO-BUILD-S4: a provider that has not switched upto on does not offer it and takes no upto payment", async () => {
  const on = setup();
  const offer = await uptoOffer(on.call);
  const off = setup({ file: {} });
  assert.deepEqual((await accepts(off.call)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
  const response = await pay(off.call, payment(offer).header);
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "unsupported_scheme");
  assert.deepEqual(off.desk.events, []);
  // Switched on in the file but started without the desk: the same.
  const noDesk = setup({ noDesk: true });
  assert.deepEqual((await accepts(noDesk.call)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
});

test("RAP-X402UPTO-BUILD-S4: the config takes it for USDC chat providers only, and the metadata says what it is", () => {
  assert.equal(config().upto.enabled, false);
  const on = config(UPTO_ON);
  assert.deepEqual(on.upto, { enabled: true, maxFailedSettlesPerHour: 20, maxOpenChannels: 50, file: ".rap-provider/upto-channels.jsonl" });
  assert.deepEqual((providerMetadata(on) as { payments: { upto: unknown } }).payments.upto, { scheme: "upto", rail: "x402-upto", refundOfUnusedTokens: true, judge: false, rating: false });
  assert.equal((providerMetadata(config()) as { payments?: unknown }).payments, undefined);
  const errors = (file: Partial<ProviderConfigFile>) => {
    const parsed = parseProviderConfig(configFile(file), {});
    return parsed.ok ? [] : parsed.errors;
  };
  assert.ok(errors({ payments: { upto: { enabled: true, maxOpenChannels: 0 } } }).some((e) => e.startsWith("payments.upto.maxOpenChannels")));
  assert.ok(errors({ payments: { upto: { enabled: true } }, price: { currency: "SOL", inputPerMillionTokens: "1", outputPerMillionTokens: "1" } } as Partial<ProviderConfigFile>).some((e) => e.includes("USDC only")));
});

test("RAP-X402UPTO-BUILD-S5: at its limit of channels still holding rent, the provider stops offering upto", async () => {
  const { call } = setup({ file: { payments: { upto: { enabled: true, maxOpenChannels: 1 } } } });
  assert.equal((await pay(call, payment(await uptoOffer(call)).header)).status, 200);
  assert.deepEqual((await accepts(call)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
});

function record(over: Partial<UptoChannelRecord> & { channel: string }): UptoChannelRecord {
  return { payer: buyer.toBase58(), mint: USDC.toBase58(), deposit: "8724", openSlot: (CURRENT_SLOT - 5n).toString(), expiresAt: Math.floor(NOW / 1000) + 300, bodyHash: sha(BODY), bucket: uptoBucket(NOW), openTransaction: OPEN_TX, status: "open", atMs: NOW - 10 * 60_000, ...over };
}

test("RAP-X402UPTO-BUILD-S5: after a stop, the next start closes what was left open and finishes what was signed", async () => {
  const chain = fakeChain(null);
  const key = new PublicKey(voucherSigner(provider.secretKey, `${sha(BODY)}|${uptoBucket(NOW)}`).publicKey);
  const journal = new MemoryUptoJournal();
  const [midCall, neverLanded, signedLanded] = [Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58()];
  // Stopped while the model was answering: the channel is open on chain.
  journal.record(record({ channel: midCall }));
  chain.accounts.set(midCall, channelAccount({ signer: key, deposit: 8724n, openSlot: CURRENT_SLOT - 5n }));
  // Stopped before the open was seen, and it never landed.
  journal.record(record({ channel: neverLanded, status: "opening", openTransaction: "" }));
  // Stopped after a claim was sent; it landed.
  const landedSignature = "7".repeat(88);
  journal.record(record({ channel: signedLanded, status: "claim_signed", charged: "200", fee: "5", claimTransaction: landedSignature, claimLastValidBlockHeight: 1_000 }));
  chain.landed.add(landedSignature);
  const { handler, logs } = setup({ chain, journal });
  const swept = await handler.sweepUpto();
  assert.deepEqual(swept.sort((a, b) => a.status.localeCompare(b.status)), [{ channel: signedLanded, status: "claimed" }, { channel: midCall, status: "returned" }, { channel: neverLanded, status: "void" }].sort((a, b) => a.status.localeCompare(b.status)));
  // Only the open channel needed a transaction: a close at zero.
  assert.equal(chain.sent.length, 1);
  assert.deepEqual([...chain.sent[0]![0]!.data], [4, 0]);
  assert.ok(logs.some((entry) => entry.event === "upto_returned" && entry.channel === midCall));
  assert.equal(await statusOf(journal, neverLanded), undefined);
  // A second sweep sends nothing more.
  await handler.sweepUpto();
  assert.equal(chain.sent.length, 1);
});

test("RAP-X402UPTO-BUILD-S5: a claim whose voucher ran out can only be closed at zero, and the operator is told", async () => {
  const chain = fakeChain(null);
  const key = new PublicKey(voucherSigner(provider.secretKey, `${sha(BODY)}|${uptoBucket(NOW)}`).publicKey);
  const journal = new MemoryUptoJournal();
  const channel = Keypair.generate().publicKey.toBase58();
  journal.record(record({ channel, status: "claim_signed", charged: "200", fee: "5", claimTransaction: "8".repeat(88), claimLastValidBlockHeight: 1_000, expiresAt: Math.floor(NOW / 1000) - 1 }));
  chain.accounts.set(channel, channelAccount({ signer: key, deposit: 8724n, openSlot: CURRENT_SLOT - 5n }));
  const { handler, logs } = setup({ chain, journal });
  assert.deepEqual(await handler.sweepUpto(), [{ channel, status: "returned" }]);
  assert.deepEqual([...chain.sent[0]![0]!.data], [4, 0]);
  assert.ok(logs.some((entry) => entry.event === "upto_claim_expired" && entry.alert === true));
});

test("RAP-X402UPTO-BUILD-S5: rent comes back once the channel's slot window has passed, in one transaction for several channels", async () => {
  const chain = fakeChain(null);
  const key = new PublicKey(voucherSigner(provider.secretKey, `${sha(BODY)}|${uptoBucket(NOW)}`).publicKey);
  const journal = new MemoryUptoJournal();
  const old = (CURRENT_SLOT - CHANNEL_OPEN_SLOT_WINDOW - 1n).toString();
  const [a, b, gone, young] = [0, 1, 2, 3].map(() => Keypair.generate().publicKey.toBase58());
  for (const channel of [a!, b!]) {
    journal.record(record({ channel, status: "claimed", charged: "200", fee: "5", openSlot: old }));
    chain.accounts.set(channel, channelAccount({ signer: key, deposit: 8724n, openSlot: BigInt(old), status: 2 }));
  }
  // Already closed on chain.
  journal.record(record({ channel: gone!, status: "returned", openSlot: old }));
  // Inside its window still.
  journal.record(record({ channel: young!, status: "claimed", openSlot: (CURRENT_SLOT - CHANNEL_OPEN_SLOT_WINDOW).toString() }));
  const { handler, logs } = setup({ chain, journal });
  const swept = await handler.sweepUpto();
  assert.deepEqual(swept.map((entry) => entry.status), ["reclaimed", "reclaimed", "reclaimed"]);
  assert.equal(chain.sent.length, 1);
  assert.equal(chain.sent[0]!.length, 2);
  assert.ok(chain.sent[0]!.every(isReclaim));
  assert.deepEqual(chain.sent[0]!.map((ix) => ix.keys[0]!.pubkey.toBase58()).sort(), [a!, b!].sort());
  assert.ok(chain.sent[0]!.every((ix) => ix.keys[1]!.pubkey.equals(provider.publicKey)));
  assert.ok(logs.some((entry) => entry.event === "upto_rent_reclaimed" && entry.channels === 2));
  assert.deepEqual((await journal.unfinished()).map((entry) => entry.channel), [young!]);
});

test("upto: the file journal keeps one line an event, private to the owner, and survives a torn last line", () => {
  const path = join(mkdtempSync(join(tmpdir(), "rap-upto-")), "nested", "channels.jsonl");
  const journal = new FileUptoJournal(path);
  const [a, b] = [Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58()];
  journal.record(record({ channel: a }));
  journal.record(record({ channel: b }));
  journal.record(record({ channel: a, status: "reclaimed" }));
  // A stop in the middle of a write leaves half a line: the events before it stand.
  appendFileSync(path, '{"channel":"half');
  assert.deepEqual(new FileUptoJournal(path).unfinished().map((entry) => entry.channel), [b]);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  // Holds no key and no request text.
  const written = readFileSync(path, "utf8");
  assert.ok(!written.includes("xxxx"));
  assert.equal(written.trim().split("\n").length, 4);
});

// A decision provider (#1420) with `upto` switched on: the ceiling is one decision, claimed whole for a valid answer and not at all otherwise.
const DECIDER = { decision: { answers: ["spam", "not_spam"] }, price: { currency: "USDC", perDecision: "0.0002" }, budgets: { enabled: true }, payments: { upto: { enabled: true } } } as Partial<ProviderConfigFile>;
const ASK = JSON.stringify({ input: "WIN A FREE CRUISE, click now" });

test("RAP-X402UPTO-BUILD-S1: a decision provider is paid one decision through a channel, and offers no RAP escrow lock", async () => {
  const { call, chain } = setup({ file: DECIDER, replies: ["not_spam"] });
  const offered = await accepts(call, ASK);
  assert.deepEqual(offered.map((entry) => entry.scheme), ["upto"]);
  assert.equal(offered[0]!.amount, "200");
  const response = await pay(call, payment(offered[0]!).header, ASK);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { reddi: { decision: { answer: string }; payment: Record<string, unknown> } };
  assert.equal(body.reddi.decision.answer, "not_spam");
  assert.equal(body.reddi.payment.charged, "0.0002");
  assert.equal(body.reddi.payment.refund, "0");
  const settle = decodePaymentResponse(response.headers.get("payment-response")!)!;
  assert.equal(settle.amount, "200");
  // One claim: the whole ceiling, with the fee in it.
  assert.equal(chain.sent.length, 1);
});

test("RAP-X402UPTO-BUILD-S3: a decision whose answer is not a declared one closes the channel at zero", async () => {
  const { call, chain, upstream } = setup({ file: DECIDER, replies: ["maybe", "perhaps"] });
  const offer = await uptoOffer(call, ASK);
  const response = await pay(call, payment(offer).header, ASK);
  assert.equal(response.status, 502);
  const body = (await response.json()) as { error: { code: string }; charged: boolean; returnTransaction: string };
  assert.equal(body.error.code, "decision_invalid");
  assert.equal(body.charged, false);
  assert.equal(upstream.calls, 2);
  // Closed with a voucher for nothing: no fee transfer rides in it.
  assert.equal(chain.sent.length, 1);
  assert.equal(chain.sent[0]!.some((ix) => isTransfer(ix)), false);
});

// A speech provider (#1418) with `upto` switched on: the ceiling is the longest the script can run, the claim is the clip's measured length.
test("RAP-X402UPTO-BUILD-S1: a media provider is paid for the measured result through a channel, and the rest goes back", async () => {
  const file = { upstream: undefined, price: { currency: "USDC", perSecond: "0.02" }, media: { kind: "speech", adapter: { type: "mock" }, results: { dir: mkdtempSync(join(tmpdir(), "rap-media-upto-")) } }, payments: { upto: { enabled: true } } } as never as Partial<ProviderConfigFile>;
  const media = createMediaDesk({ media: config(file).media!, publicUrl: "http://localhost:8787" });
  const { call, chain } = setup({ file, upstream: media.upstream });
  const body = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ action: "run", job: { prompt: "Ship the feature. Skip the SaaS. Thirty characters more." } }) }] });
  const offer = await uptoOffer(call, body);
  const ceiling = BigInt(offer.amount);
  const response = await pay(call, payment(offer).header, body);
  assert.equal(response.status, 200);
  const answer = (await response.json()) as { choices: { message: { content: string } }[]; reddi: { payment: { charged: string; refund: string } } };
  const result = JSON.parse(answer.choices[0]!.message.content) as { status: string; files: { seconds: number }[] };
  assert.equal(result.status, "ready");
  const charged = BigInt(decodePaymentResponse(response.headers.get("payment-response")!)!.amount!);
  // 0.02 USDC a second is 20 base units a millisecond of the clip that was made.
  assert.equal(charged, BigInt(Math.round(result.files[0]!.seconds * 1000)) * 20n);
  assert.ok(charged > 0n && charged < ceiling, `charged ${charged} of ${ceiling}`);
  assert.equal(chain.sent.length, 1);
  // A status call gets no upto offer: it belongs to a Budget.
  const status = await accepts(call, JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ action: "status", task: "t_AAAAAAAAAAAAAAAAAAAAAA" }) }] }));
  assert.deepEqual(status.map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
});
