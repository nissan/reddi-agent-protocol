import { pinLaunchRateClock } from "./launch-clock.js";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import { decodePaymentRequired, decodePaymentResponse, ESCROW_PROTOCOL_TREASURY, MemoryNonceReplayStore, RAP_ESCROW_SCHEME, type X402V2Requirements } from "@redditech/x402-solana";
import { PublicKey } from "@solana/web3.js";
import { createProviderHandler, providerMetadata, PROVIDER_RECEIPT_HEADER } from "../src/handler.js";
import { parseProviderConfig, type ProviderConfigFile } from "../src/config.js";
import { EXACT_OFFER_SECONDS, EXACT_SCHEME, ExactMemos, FileExactJournal, MemoryExactJournal, exactRefundInstruction, type ExactJournal, type ExactPaymentPayload, type ExactSettled, type ExactSettler, type ExactTerms, type ExactVerdict } from "../src/exact.js";
import { UpstreamError, type Upstream } from "../src/upstream.js";
import { createMediaDesk } from "../src/media.js";
import type { MediaAdapter } from "../src/media-adapters.js";
import { ata, buyer, config, configFile, fakeChain, provider, TOKEN_PROGRAM, USDC, type FakeChain } from "./helpers.js";

pinLaunchRateClock();

const DEVNET_CAIP2 = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const PAYMENT_TX = "4".repeat(88);
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signMessage = (message: Uint8Array) => edSign(null, message, privateKey);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BODY = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(400) }] });
const EXACT_ON: Partial<ProviderConfigFile> = { payments: { exact: { enabled: true } } };

/** A settler that records what it was asked, in order, and answers as told. It moves nothing. */
function fakeSettler(over: { verify?: ExactVerdict; settle?: ExactSettled | Error } = {}) {
  const settler: ExactSettler & { events: string[]; verified: { payment: ExactPaymentPayload; requirements: X402V2Requirements }[]; settledWith: X402V2Requirements[]; next: typeof over } = {
    events: [],
    verified: [],
    settledWith: [],
    next: over,
    terms: () => ({ feePayer: provider.publicKey.toBase58(), transactionVersions: [0, 1] }),
    async verify(payment, requirements) {
      settler.events.push("verify");
      settler.verified.push({ payment, requirements });
      return settler.next.verify ?? { ok: true, payer: buyer.toBase58() };
    },
    async settle(_payment, requirements) {
      settler.events.push("settle");
      settler.settledWith.push(requirements);
      if (settler.next.settle instanceof Error) throw settler.next.settle;
      return settler.next.settle ?? { ok: true, transaction: PAYMENT_TX, payer: buyer.toBase58() };
    },
  };
  return settler;
}

function setup(options: { chain?: FakeChain; file?: Partial<ProviderConfigFile>; settler?: ReturnType<typeof fakeSettler> | null; journal?: ExactJournal; upstreamError?: Error; replies?: string[]; upstream?: Upstream } = {}) {
  const chain = options.chain ?? fakeChain(null);
  const settler = options.settler === null ? undefined : options.settler ?? fakeSettler();
  const clock = { now: NOW };
  const upstream: Upstream & { calls: number } = {
    calls: 0,
    async createChatCompletion() {
      upstream.calls += 1;
      settler?.events.push("model");
      if (options.upstreamError) throw options.upstreamError;
      return { id: "c1", choices: [{ message: { role: "assistant", content: options.replies?.shift() ?? "hello" } }], usage: { prompt_tokens: 120, completion_tokens: 33 } };
    },
  };
  const journal = options.journal ?? new MemoryExactJournal();
  const logs: Record<string, unknown>[] = [];
  const handler = createProviderHandler(config(options.file ?? EXACT_ON), { chain, upstream: options.upstream ?? upstream, replayStore: new MemoryNonceReplayStore(), ...(settler ? { exact: settler } : {}), exactJournal: journal, signMessage, now: () => new Date(clock.now), log: (event) => logs.push(event) });
  const call = (headers: Record<string, string> = {}, body = BODY) => handler(new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  return { chain, upstream, call, settler: settler!, journal, handler, clock, logs };
}

type Call = ReturnType<typeof setup>["call"];

async function accepts(call: Call, body = BODY): Promise<X402V2Requirements[]> {
  const response = await call({}, body);
  assert.equal(response.status, 402);
  return decodePaymentRequired(response.headers.get("payment-required")!)!.accepts;
}

async function exactOffer(call: Call, body = BODY): Promise<X402V2Requirements> {
  const offer = (await accepts(call, body)).find((entry) => entry.scheme === EXACT_SCHEME);
  assert.ok(offer, "an exact offer");
  return offer;
}

/** What the standard client sends: the offer it accepted and its partly signed transaction. The settler is a fake, so the transaction is a placeholder. */
function paymentSignature(accepted: X402V2Requirements, over: Record<string, unknown> = {}): string {
  return Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "http://localhost:8787/v1/chat/completions" }, accepted, payload: { transaction: "AAAA" }, ...over })).toString("base64");
}

const pay = (call: Call, accepted: X402V2Requirements, body = BODY, over: Record<string, unknown> = {}) => call({ "payment-signature": paymentSignature(accepted, over) }, body);

test("RAP-X402EXACT-S1: a provider with exact on offers it after RAP escrow, at a fixed price with the RAP fee as a split", async () => {
  const { call, settler } = setup();
  const offered = await accepts(call);
  assert.deepEqual(offered.map((entry) => entry.scheme), [RAP_ESCROW_SCHEME, EXACT_SCHEME]);
  const exact = offered[1]!;
  // The price of the request at its output limit: the least a lock for it may hold.
  assert.equal(exact.amount, (offered[0]!.extra as { minimumLock: string }).minimumLock);
  // This request's input bound plus its 500 token output limit at list price, in base units of USDC.
  assert.equal(exact.amount, "8724");
  assert.equal(exact.network, DEVNET_CAIP2);
  assert.equal(exact.asset, USDC.toBase58());
  assert.equal(exact.payTo, provider.publicKey.toBase58());
  assert.equal(exact.maxTimeoutSeconds, EXACT_OFFER_SECONDS);
  const extra = exact.extra as { feePayer: string; memo: string; splits: { payTo: string; amount: string }[]; transactionVersions: number[]; rap: Record<string, unknown> };
  assert.equal(extra.feePayer, provider.publicKey.toBase58());
  assert.deepEqual(extra.transactionVersions, [0, 1]);
  // Short: the standard client's compute limit leaves little room for a long memo.
  assert.match(extra.memo, /^rap1:[A-Za-z0-9_-]{30}$/);
  // 2.5% before 1 April 2027, rounded down, out of the amount.
  const fee = (BigInt(exact.amount) * 250n) / 10_000n;
  assert.ok(fee > 0n);
  assert.deepEqual(extra.splits, [{ payTo: ESCROW_PROTOCOL_TREASURY.toBase58(), amount: fee.toString(), memo: "RAP fee" }]);
  assert.deepEqual(extra.rap, { rail: "x402-exact", refundOfUnusedTokens: false, judge: false, rating: false });
  // Quoting takes nothing and asks the settler nothing.
  assert.deepEqual(settler.events, []);
});

test("RAP-X402EXACT-S1: a paid call takes the payment first, then answers with PAYMENT-RESPONSE and a signed receipt", async () => {
  const { call, settler, upstream, journal, chain } = setup();
  const offer = await exactOffer(call);
  const response = await pay(call, offer);
  assert.equal(response.status, 200);
  // Checked, then taken, then the model: never the model on an unconfirmed payment.
  assert.deepEqual(settler.events, ["verify", "settle", "model"]);
  assert.equal(upstream.calls, 1);
  // The transaction is held to the provider's own terms and the memo it issued.
  assert.deepEqual(settler.settledWith[0], offer);
  const body = (await response.json()) as { choices: unknown[]; reddi: { payment: Record<string, unknown> } };
  const fee = (BigInt(offer.amount) * 250n) / 10_000n;
  assert.equal(body.reddi.payment.rail, "x402-exact");
  assert.equal(body.reddi.payment.settlement, "direct");
  assert.equal(body.reddi.payment.transaction, PAYMENT_TX);
  assert.equal(body.reddi.payment.refundOfUnusedTokens, false);
  const settle = decodePaymentResponse(response.headers.get("payment-response")!)!;
  assert.equal(settle.success, true);
  assert.equal(settle.transaction, PAYMENT_TX);
  assert.equal(settle.network, DEVNET_CAIP2);
  assert.equal(settle.payer, buyer.toBase58());
  assert.equal(settle.amount, offer.amount);
  const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as { receipt: { payment: Record<string, unknown>; requestHash: string } };
  const verified = verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58() });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(signed.receipt.requestHash, sha(BODY));
  assert.deepEqual(signed.receipt.payment, { network: "solana-devnet", txSignature: PAYMENT_TX, currency: "USDC", mint: USDC.toBase58(), amount: offer.amount, fee: { amount: fee.toString(), treasury: ESCROW_PROTOCOL_TREASURY.toBase58() }, payer: buyer.toBase58(), settlement: "direct" });
  // Recorded as taken before the model ran and as served after: nothing left to send back, and nothing sent by the provider.
  assert.deepEqual(await journal.unfinished(), []);
  assert.equal(chain.sent.length, 0);
});

test("RAP-X402EXACT-S2: a payment that names other terms than this request's is refused before the settler sees it", async () => {
  for (const [change, code] of [
    [{ amount: "1" }, "amount_mismatch"],
    [{ asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }, "asset_mismatch"],
    [{ payTo: buyer.toBase58() }, "pay_to_mismatch"],
    [{ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, "network_mismatch"],
  ] as const) {
    const { call, settler, upstream } = setup();
    const offer = await exactOffer(call);
    const response = await pay(call, { ...offer, ...change });
    assert.equal(response.status, 402, code);
    const body = (await response.json()) as { error: { code: string }; charged: boolean };
    assert.equal(body.error.code, code);
    assert.equal(body.charged, false);
    // The price again, with a fresh memo.
    assert.ok(decodePaymentRequired(response.headers.get("payment-required")!)!.accepts.some((entry) => entry.scheme === EXACT_SCHEME));
    assert.deepEqual(settler.events, []);
    assert.equal(upstream.calls, 0);
  }
});

test("RAP-X402EXACT-S2: a memo this provider did not issue for this request at this price is refused", async () => {
  const { call, settler, clock } = setup();
  const offer = await exactOffer(call);
  const memo = (offer.extra as { memo: string }).memo;
  const withMemo = (value: unknown) => ({ ...offer, extra: { ...offer.extra, memo: value } });
  const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
  // Made up, altered, or missing.
  assert.equal(await code(await pay(call, withMemo("rap1:invented"))), "memo_unknown");
  assert.equal(await code(await pay(call, withMemo(memo.slice(0, -2) + (memo.endsWith("AA") ? "BB" : "AA")))), "memo_unknown");
  assert.equal(await code(await pay(call, withMemo(undefined))), "memo_unknown");
  // Issued for another request: a payment cannot be moved to a different body.
  const other = JSON.stringify({ messages: [{ role: "user", content: "y".repeat(400) }] });
  assert.equal(await code(await pay(call, offer, other)), "memo_unknown");
  // Issued by another process (after a restart).
  const elsewhere = setup();
  assert.equal(await code(await pay(elsewhere.call, offer)), "memo_unknown");
  // Past its time.
  clock.now = NOW + (EXACT_OFFER_SECONDS + 1) * 1000;
  assert.equal(await code(await pay(call, offer)), "memo_expired");
  assert.deepEqual(settler.events, []);
});

test("RAP-X402EXACT-S2: a transaction the settler refuses is not sent, costs the provider nothing and the model does not run", async () => {
  // Wrong transfer, missing fee leg, an instruction touching the fee payer: all are the reference verifier's refusals.
  const settler = fakeSettler({ verify: { ok: false, reason: "invalid_exact_svm_payload_split_transfer_missing" } });
  const { call, upstream, chain } = setup({ settler });
  const offer = await exactOffer(call);
  const response = await pay(call, offer);
  assert.equal(response.status, 402);
  const body = (await response.json()) as { error: { code: string }; charged: boolean; reason: string };
  assert.equal(body.error.code, "payment_invalid");
  assert.equal(body.reason, "invalid_exact_svm_payload_split_transfer_missing");
  assert.equal(body.charged, false);
  assert.deepEqual(settler.events, ["verify"]);
  assert.equal(upstream.calls, 0);
  assert.equal(chain.sent.length, 0);
  // Not used up: the same offer can still be paid with a good transaction.
  settler.next = {};
  assert.equal((await pay(call, offer)).status, 200);
});

test("RAP-X402EXACT-S2: one payment buys one call", async () => {
  const { call, settler, upstream } = setup();
  const offer = await exactOffer(call);
  assert.equal((await pay(call, offer)).status, 200);
  const again = await pay(call, offer);
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { error: { code: string } }).error.code, "memo_spent");
  assert.deepEqual(settler.events, ["verify", "settle", "model"]);
  assert.equal(upstream.calls, 1);
});

test("RAP-X402EXACT-S2: malformed payments and payments mixed with RAP headers are refused", async () => {
  const { call, settler } = setup();
  const offer = await exactOffer(call);
  const noTransaction = await pay(call, offer, BODY, { payload: {} });
  assert.equal(noTransaction.status, 402);
  assert.equal(((await noTransaction.json()) as { error: { code: string } }).error.code, "payment_malformed");
  const wrongVersion = await pay(call, offer, BODY, { x402Version: 1 });
  assert.equal(((await wrongVersion.json()) as { error: { code: string } }).error.code, "payment_malformed");
  const mixed = await call({ "payment-signature": paymentSignature(offer), "x402-payment": "{}" });
  assert.equal(mixed.status, 400);
  assert.deepEqual(settler.events, []);
});

test("RAP-X402EXACT-S2: a payment refused before it left the provider can be tried again; one that may have landed is not run and is flagged", async () => {
  const refusedLocally = fakeSettler({ settle: { ok: false, reason: "transaction_simulation_failed", landed: false, sent: false } });
  const first = setup({ settler: refusedLocally });
  const offer = await exactOffer(first.call);
  const response = await pay(first.call, offer);
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { error: { code: string }; charged: boolean }).error.code, "payment_failed");
  assert.equal(first.upstream.calls, 0);
  refusedLocally.next = {};
  assert.equal((await pay(first.call, offer)).status, 200);

  for (const settle of [{ ok: false as const, reason: "settlement_pending", landed: "unknown" as const, sent: true, transaction: PAYMENT_TX }, new Error("socket closed")]) {
    const second = setup({ settler: fakeSettler({ settle }) });
    const unknown = await pay(second.call, await exactOffer(second.call));
    assert.equal(unknown.status, 502);
    const body = (await unknown.json()) as { error: { code: string }; charged: string };
    assert.equal(body.error.code, "payment_unconfirmed");
    assert.equal(body.charged, "unknown");
    assert.equal(second.upstream.calls, 0);
    // No refund is sent on a guess; the operator is alerted.
    assert.equal(second.chain.sent.length, 0);
    assert.ok(second.logs.some((event) => event.event === "exact_settle_failed" && event.alert === true));
    // The model slot taken for the call was given back.
    assert.equal((await second.call()).status, 402);
  }
});

test("RAP-X402EXACT-S3: a payment not seen to land is looked at again, and sent back if it landed, since its call never ran", async () => {
  const settler = fakeSettler({ settle: { ok: false, reason: "settlement_pending", landed: "unknown", sent: true, transaction: PAYMENT_TX } });
  const { call, handler, chain, journal, upstream } = setup({ settler });
  const offer = await exactOffer(call);
  assert.equal((await pay(call, offer)).status, 502);
  assert.equal((await journal.unfinished())[0]!.status, "unconfirmed");
  // Still not seen: kept, nothing sent.
  assert.deepEqual(await handler.reconcileExact(), [{ memo: (offer.extra as { memo: string }).memo, status: "pending" }]);
  assert.equal(chain.sent.length, 0);
  // The same offer cannot be paid a second time while the first payment may land.
  assert.equal((await pay(call, offer)).status, 409);
  // Seen to have landed: the whole amount goes back, once.
  settler.next = {};
  assert.deepEqual(await handler.reconcileExact(), [{ memo: (offer.extra as { memo: string }).memo, status: "refunded" }]);
  assert.equal(chain.sent.length, 1);
  assert.equal(Buffer.from(chain.sent[0]![0]!.data).readBigUInt64LE(1), BigInt(offer.amount));
  assert.deepEqual(await handler.reconcileExact(), []);
  assert.deepEqual(await journal.unfinished(), []);
  assert.equal(upstream.calls, 0);

  // One that turns out not to have landed is dropped, and nothing is sent back.
  const other = setup({ settler: fakeSettler({ settle: { ok: false, reason: "settlement_pending", landed: "unknown", sent: true, transaction: PAYMENT_TX } }) });
  const second = await exactOffer(other.call);
  assert.equal((await pay(other.call, second)).status, 502);
  other.settler.next = { settle: { ok: false, reason: "invalid_exact_svm_transaction_failed", landed: false, sent: true, transaction: PAYMENT_TX } };
  assert.deepEqual(await other.handler.reconcileExact(), [{ memo: (second.extra as { memo: string }).memo, status: "void" }]);
  assert.equal(other.chain.sent.length, 0);
  assert.deepEqual(await other.journal.unfinished(), []);
});

test("RAP-X402EXACT-S2: too many failed sponsored transactions in an hour withdraw the offer", async () => {
  const settler = fakeSettler({ settle: { ok: false, reason: "invalid_exact_svm_transaction_failed", landed: false, sent: true, transaction: PAYMENT_TX } });
  const { call, clock } = setup({ settler, file: { payments: { exact: { enabled: true, maxFailedSettlesPerHour: 2 } } } });
  // Sent, failed on chain: nothing moved, and the provider paid the network fee each time.
  for (let i = 0; i < 2; i += 1) assert.equal((await pay(call, await exactOffer(call))).status, 402);
  assert.deepEqual((await accepts(call)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
  clock.now = NOW + 3_600_001;
  assert.deepEqual((await accepts(call)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME, EXACT_SCHEME]);
});

test("RAP-X402EXACT-S3: when the model fails after the payment landed, the whole amount goes back by transfer", async () => {
  const { call, chain, settler, journal } = setup({ upstreamError: new UpstreamError("down", 500) });
  const offer = await exactOffer(call);
  const response = await pay(call, offer);
  assert.equal(response.status, 502);
  assert.deepEqual(settler.events, ["verify", "settle", "model"]);
  const body = (await response.json()) as { error: { code: string }; charged: boolean; refundSignature: string; paymentTransaction: string };
  assert.equal(body.error.code, "model_unavailable");
  assert.equal(body.charged, false);
  assert.equal(body.paymentTransaction, PAYMENT_TX);
  assert.equal(body.refundSignature, "decline-1");
  // One transfer of the full amount, fee leg included, from the provider's token account to the payer's.
  assert.equal(chain.sent.length, 1);
  const expected = exactRefundInstruction({ provider: provider.publicKey, payer: buyer, mint: USDC, tokenProgram: TOKEN_PROGRAM, decimals: 6, amount: BigInt(offer.amount) });
  const sent = chain.sent[0]![0]!;
  assert.equal(sent.programId.toBase58(), TOKEN_PROGRAM.toBase58());
  assert.deepEqual(sent.keys.map((key) => key.pubkey.toBase58()), [ata(provider.publicKey).toBase58(), USDC.toBase58(), ata(buyer).toBase58(), provider.publicKey.toBase58()]);
  assert.deepEqual(Buffer.from(sent.data), Buffer.from(expected.data));
  assert.equal(Buffer.from(sent.data).readBigUInt64LE(1), BigInt(offer.amount));
  const settle = decodePaymentResponse(response.headers.get("payment-response")!)!;
  assert.equal(settle.success, false);
  assert.equal(settle.transaction, "decline-1");
  assert.equal(response.headers.get(PROVIDER_RECEIPT_HEADER), null);
  assert.deepEqual(await journal.unfinished(), []);
});

test("RAP-X402EXACT-S3: when the refund cannot be sent, the provider signs what it owes and does not send it again by itself", async () => {
  const chain = fakeChain(null);
  chain.failSend = true;
  const { call, journal, handler, logs } = setup({ chain, upstreamError: new UpstreamError("down", 500) });
  const offer = await exactOffer(call);
  const response = await pay(call, offer);
  assert.equal(response.status, 502);
  const body = (await response.json()) as { charged: boolean; debt: { statement: Record<string, string>; signature: string } };
  assert.equal(body.charged, true);
  assert.equal(body.debt.statement.schema, "reddi.exact-debt.v1");
  assert.equal(body.debt.statement.provider, provider.publicKey.toBase58());
  assert.equal(body.debt.statement.payer, buyer.toBase58());
  assert.equal(body.debt.statement.amount, offer.amount);
  assert.equal(body.debt.statement.paymentTransaction, PAYMENT_TX);
  // The statement is signed by the provider wallet.
  const publicKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
  assert.deepEqual(Buffer.from(body.debt.signature, "base64"), edSign(null, Buffer.from(JSON.stringify(body.debt.statement), "utf8"), publicKey));
  assert.equal(response.headers.get("payment-response"), null);
  assert.equal((await journal.unfinished())[0]!.status, "owed");
  // At the next start an owed refund is flagged, not sent: the first send may have landed.
  chain.failSend = false;
  assert.deepEqual(await handler.refundUnservedExact(), []);
  assert.equal(chain.sent.length, 0);
  assert.ok(logs.filter((event) => event.event === "exact_refund_owed" && event.alert === true).length >= 2);
});

test("RAP-X402EXACT-S3: a payment taken before a stop and never answered is sent back at the next start, once", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "rap-exact-")), "exact-payments.jsonl");
  const before = new FileExactJournal(path);
  before.record({ memo: "rap1:a", payer: buyer.toBase58(), amount: "9000", mint: USDC.toBase58(), transaction: PAYMENT_TX, status: "paid", atMs: NOW });
  before.record({ memo: "rap1:b", payer: buyer.toBase58(), amount: "100", mint: USDC.toBase58(), transaction: "3".repeat(88), status: "paid", atMs: NOW });
  before.record({ memo: "rap1:b", payer: buyer.toBase58(), amount: "100", mint: USDC.toBase58(), transaction: "3".repeat(88), status: "served", atMs: NOW });
  // A new process reads the same file.
  const { handler, chain } = setup({ journal: new FileExactJournal(path) });
  assert.deepEqual(await handler.refundUnservedExact(), [{ memo: "rap1:a", status: "refunded" }]);
  assert.equal(chain.sent.length, 1);
  assert.equal(Buffer.from(chain.sent[0]![0]!.data).readBigUInt64LE(1), 9000n);
  assert.deepEqual(await handler.refundUnservedExact(), []);
  assert.equal(chain.sent.length, 1);
});

test("RAP-X402EXACT-S4: a provider that has not switched exact on offers only RAP escrow and takes no exact payment", async () => {
  // Off in the config, with a settler present; and on in the config with no settler (a serverless host).
  for (const options of [{ file: {} }, { file: EXACT_ON, settler: null }] as const) {
    const on = setup();
    const offer = await exactOffer(on.call);
    const off = setup(options);
    assert.deepEqual((await accepts(off.call)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
    const response = await pay(off.call, offer);
    assert.equal(response.status, 402);
    const body = (await response.json()) as { error: { code: string }; charged: boolean };
    assert.equal(body.error.code, "unsupported_scheme");
    assert.equal(body.charged, false);
    assert.deepEqual(decodePaymentRequired(response.headers.get("payment-required")!)!.accepts.map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
    assert.equal(off.upstream.calls, 0);
    if (off.settler) assert.deepEqual(off.settler.events, []);
  }
});

test("exact: a busy provider does not take the payment", async () => {
  const { call, settler, upstream } = setup({ file: { ...EXACT_ON, capacity: { requestsPerMinute: 1 } } });
  const first = await exactOffer(call);
  const second = await exactOffer(call);
  assert.equal((await pay(call, first)).status, 200);
  const response = await pay(call, second);
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as { charged: boolean }).charged, false);
  assert.deepEqual(settler.events, ["verify", "settle", "model"]);
  assert.equal(upstream.calls, 1);
});

test("exact: a price too small for a fee carries no split, and the receipt states a fee of zero", async () => {
  const { call } = setup({ file: { ...EXACT_ON, price: { currency: "USDC", inputPerMillion: "0.01", outputPerMillion: "0.01", maxOutputTokens: 10 } } });
  const offer = await exactOffer(call, JSON.stringify({ messages: [{ role: "user", content: "hi" }], max_tokens: 5 }));
  assert.ok(BigInt(offer.amount) > 0n && (BigInt(offer.amount) * 250n) / 10_000n === 0n);
  assert.equal((offer.extra as { splits?: unknown }).splits, undefined);
});

test("exact: memos are single use, bound to the terms, and released only when asked", () => {
  const memos = new ExactMemos();
  const terms: ExactTerms = { caip2: DEVNET_CAIP2, mint: USDC.toBase58(), payTo: provider.publicKey.toBase58(), amount: 1000n, fee: 25n, treasury: ESCROW_PROTOCOL_TREASURY.toBase58(), feePayer: provider.publicKey.toBase58() };
  const memo = memos.issue(sha("a"), terms, NOW);
  assert.equal(Buffer.byteLength(memo), 35);
  assert.deepEqual(memos.check(memo, sha("a"), terms, NOW), { ok: true });
  // Another price, another fee, another fee payer: not the offer that was made.
  for (const changed of [{ amount: 999n }, { fee: 0n }, { feePayer: buyer.toBase58() }, { treasury: buyer.toBase58() }]) assert.deepEqual(memos.check(memo, sha("a"), { ...terms, ...changed }, NOW), { ok: false, reason: "memo_unknown" });
  assert.equal(memos.claim(memo, NOW), true);
  assert.equal(memos.claim(memo, NOW), false);
  assert.deepEqual(memos.check(memo, sha("a"), terms, NOW), { ok: false, reason: "memo_spent" });
  memos.release(memo);
  assert.equal(memos.claim(memo, NOW), true);
  // Two offers for the same request in the same second are different memos.
  assert.notEqual(memos.issue(sha("a"), terms, NOW), memos.issue(sha("a"), terms, NOW));
});

test("exact: the config takes it for USDC chat providers only, and says what it is in the provider's metadata", () => {
  const errors = (overrides: Partial<ProviderConfigFile>) => {
    const parsed = parseProviderConfig(configFile(overrides), {});
    return parsed.ok ? [] : parsed.errors;
  };
  assert.deepEqual(errors(EXACT_ON), []);
  assert.ok(errors({ ...EXACT_ON, price: { currency: "AUDD", inputPerMillion: "3", outputPerMillion: "15", maxOutputTokens: 500 }, mint: new PublicKey(buyer).toBase58() }).some((e) => e.includes("USDC only")));
  assert.ok(errors({ payments: { exact: { enabled: true, maxFailedSettlesPerHour: 0 } } }).some((e) => e.includes("maxFailedSettlesPerHour")));
  assert.ok(errors({ payments: { exact: "yes" } } as unknown as Partial<ProviderConfigFile>).some((e) => e.includes("payments.exact")));
  assert.equal(config().exact.enabled, false);
  assert.equal((providerMetadata(config()) as { payments?: unknown }).payments, undefined);
  assert.deepEqual((providerMetadata(config(EXACT_ON)) as { payments?: unknown }).payments, { exact: { scheme: "exact", rail: "x402-exact", refundOfUnusedTokens: false, judge: false, rating: false } });
});

// A decision provider (#1420) with `exact` switched on: one decision at its fixed price, no lock offered.
const DECIDER: Partial<ProviderConfigFile> = { decision: { answers: ["spam", "not_spam"] }, price: { currency: "USDC", perDecision: "0.0002" }, budgets: { enabled: true }, payments: { exact: { enabled: true } } } as Partial<ProviderConfigFile>;
const ASK = JSON.stringify({ input: "WIN A FREE CRUISE, click now" });

test("RAP-X402EXACT-S1: a decision provider offers exact at the price of one decision, with no RAP escrow lock", async () => {
  const { call, settler } = setup({ file: DECIDER });
  const response = await call({}, ASK);
  assert.equal(response.status, 402);
  // No lock is offered in the old headers either.
  assert.equal(response.headers.get("x402-request"), null);
  const offered = decodePaymentRequired(response.headers.get("payment-required")!)!.accepts;
  assert.deepEqual(offered.map((entry) => entry.scheme), [EXACT_SCHEME]);
  // 0.0002 USDC: one decision, whatever the input's length.
  assert.equal(offered[0]!.amount, "200");
  assert.deepEqual((offered[0]!.extra as { splits: unknown[] }).splits, [{ payTo: ESCROW_PROTOCOL_TREASURY.toBase58(), amount: "5", memo: "RAP fee" }]);
  assert.deepEqual(settler.events, []);
  const metadata = providerMetadata(config(DECIDER)) as { pricing: { settlement: string }; payments: Record<string, unknown> };
  assert.equal(metadata.pricing.settlement, "budget");
  assert.deepEqual(Object.keys(metadata.payments), ["exact"]);
});

test("RAP-X402EXACT-S1: a paid decision is taken first, answered in the declared shape and receipted at one decision", async () => {
  const { call, settler, journal } = setup({ file: DECIDER, replies: ["spam"] });
  const offer = await exactOffer(call, ASK);
  const response = await pay(call, offer, ASK);
  assert.equal(response.status, 200);
  assert.deepEqual(settler.events, ["verify", "settle", "model"]);
  const body = (await response.json()) as { choices: { message: { content: string } }[]; reddi: { decision: Record<string, unknown>; payment: Record<string, unknown> } };
  assert.deepEqual(JSON.parse(body.choices[0]!.message.content), { answer: "spam" });
  assert.equal(body.reddi.decision.answer, "spam");
  assert.equal(body.reddi.decision.decisions, 1);
  assert.equal(body.reddi.payment.rail, "x402-exact");
  assert.equal(body.reddi.payment.charged, "0.0002");
  assert.equal(body.reddi.payment.fee, "0.000005");
  // Counted as the budget path counts it: input free, one decision of output.
  assert.equal(body.reddi.payment.inputTokens, 0);
  assert.equal(body.reddi.payment.outputTokens, 1000);
  const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as { receipt: { payment: { amount: string } } };
  assert.equal(verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58() }).ok, true);
  assert.equal(signed.receipt.payment.amount, "200");
  assert.deepEqual(await journal.unfinished(), []);
});

test("RAP-X402EXACT-S3: a paid decision whose answer is not a declared one is sent back in full and counted against the hourly limit", async () => {
  const { call, chain, upstream, journal, logs } = setup({ file: { ...DECIDER, payments: { exact: { enabled: true, maxFailedSettlesPerHour: 1 } } }, replies: ["maybe", "who knows"] });
  const offer = await exactOffer(call, ASK);
  const response = await pay(call, offer, ASK);
  assert.equal(response.status, 502);
  const body = (await response.json()) as { error: { code: string }; charged: boolean; refundSignature: string };
  assert.equal(body.error.code, "decision_invalid");
  assert.equal(body.charged, false);
  // Asked twice, then the whole amount goes back by transfer.
  assert.equal(upstream.calls, 2);
  assert.equal(chain.sent.length, 1);
  assert.equal(body.refundSignature.length > 0, true);
  assert.equal(decodePaymentResponse(response.headers.get("payment-response")!)!.success, false);
  assert.deepEqual(await journal.unfinished(), []);
  assert.ok(logs.some((entry) => entry.event === "decision_invalid" && entry.rail === "x402-exact"));
  // The limit of one an hour is reached: exact is not offered again for now, so bad answers cannot drain the wallet's SOL.
  const after = await call({}, ASK);
  assert.equal(after.status, 402);
  assert.deepEqual(decodePaymentRequired(after.headers.get("payment-required")!)!.accepts, []);
});

test("RAP-X402EXACT-S2: a decision provider refuses over-long input before any payment, and a lock header gets the standard offer too", async () => {
  const { call, settler } = setup({ file: { ...DECIDER, decision: { answers: ["spam", "not_spam"], maxInputChars: 20 } } as Partial<ProviderConfigFile> });
  const offer = await exactOffer(call, JSON.stringify({ input: "short" }));
  const long = await pay(call, offer, ASK);
  assert.equal(long.status, 413);
  assert.deepEqual(settler.events, []);
  const locked = await call({ "x402-payment": JSON.stringify({ settlement: "metered-escrow", escrow: buyer.toBase58(), payer: buyer.toBase58(), nonce: "n" }) }, JSON.stringify({ input: "short" }));
  assert.equal(locked.status, 402);
  assert.equal(((await locked.json()) as { error: { code: string } }).error.code, "budget_required");
  assert.deepEqual(decodePaymentRequired(locked.headers.get("payment-required")!)!.accepts.map((entry) => entry.scheme), [EXACT_SCHEME]);
});

// A media provider (#1418) with `exact` switched on: a one-call job at the most it can cost.
function imageShop(over: { adapter?: MediaAdapter; payments?: Record<string, unknown> } = {}) {
  const file = { upstream: undefined, price: { currency: "USDC", perImage: "0.015" }, media: { kind: "image", adapter: { type: "mock" }, results: { dir: mkdtempSync(join(tmpdir(), "rap-media-exact-")) } }, payments: over.payments ?? { exact: { enabled: true } } } as never as Partial<ProviderConfigFile>;
  const desk = createMediaDesk({ media: config(file).media!, publicUrl: "http://localhost:8787", ...(over.adapter ? { adapter: over.adapter } : {}) });
  return { ...setup({ file, upstream: desk.upstream }), file };
}
const RUN_TWO = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ action: "run", job: { prompt: "a lighthouse at dusk", count: 2 } }) }], max_tokens: 4 });
const STATUS = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ action: "status", task: "t_AAAAAAAAAAAAAAAAAAAAAA" }) }], max_tokens: 4 });

test("RAP-X402EXACT-S1: a media provider prices a one-call job from the job itself and hands over the result once paid", async () => {
  const { call, settler, file } = imageShop();
  const offered = await accepts(call, RUN_TWO);
  assert.deepEqual(offered.map((entry) => entry.scheme), [RAP_ESCROW_SCHEME, EXACT_SCHEME]);
  // Two images at 0.015 USDC: the job's own count, not the larger limit the buyer named.
  assert.equal(offered[1]!.amount, "30000");
  const response = await pay(call, offered[1]!, RUN_TWO);
  assert.equal(response.status, 200);
  assert.deepEqual(settler.events, ["verify", "settle"]);
  const body = (await response.json()) as { choices: { message: { content: string } }[]; reddi: { payment: Record<string, unknown> } };
  const result = JSON.parse(body.choices[0]!.message.content) as { status: string; files: { url: string }[]; billed: { units: number } };
  assert.equal(result.status, "ready");
  assert.equal(result.files.length, 2);
  assert.equal(result.billed.units, 2);
  assert.equal(body.reddi.payment.charged, "0.03");
  assert.equal(body.reddi.payment.fee, "0.00075");
  assert.deepEqual(Object.keys((providerMetadata(config(file)) as { payments: Record<string, unknown> }).payments), ["exact"]);
});

test("RAP-X402EXACT-S2: a media provider takes no payment for anything but a one-call job it would run", async () => {
  const { call, settler } = imageShop();
  // Status belongs to a Budget: no standard offer for it.
  assert.deepEqual((await accepts(call, STATUS)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
  const offer = await exactOffer(call, RUN_TWO);
  const moved = await pay(call, offer, STATUS);
  assert.equal(moved.status, 400);
  assert.equal(((await moved.json()) as { error: { code: string } }).error.code, "budget_required");
  // A job over the provider's limit is refused the same way.
  const tooMany = await pay(call, offer, JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ action: "run", job: { prompt: "x", count: 99 } }) }] }));
  assert.equal(tooMany.status, 400);
  assert.equal(((await tooMany.json()) as { error: { code: string } }).error.code, "invalid_job");
  // Nothing was checked, sent or run for either.
  assert.deepEqual(settler.events, []);
});

test("RAP-X402EXACT-S3: a media job that fails after the payment is sent back in full and counted against the hourly limit", async () => {
  const failing: MediaAdapter = { run: async () => { throw new UpstreamError("the model server is down"); } };
  const { call, chain } = imageShop({ adapter: failing, payments: { exact: { enabled: true, maxFailedSettlesPerHour: 1 } } });
  const response = await pay(call, await exactOffer(call, RUN_TWO), RUN_TWO);
  assert.equal(response.status >= 400, true);
  const body = (await response.json()) as { charged: boolean; refundSignature: string };
  assert.equal(body.charged, false);
  assert.equal(chain.sent.length, 1);
  assert.ok(body.refundSignature);
  // The limit is reached: exact is withdrawn for the hour.
  assert.deepEqual((await accepts(call, RUN_TWO)).map((entry) => entry.scheme), [RAP_ESCROW_SCHEME]);
});
