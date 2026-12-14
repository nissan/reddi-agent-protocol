import { pinLaunchRateClock } from "./launch-clock.js";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { verifyReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import { decodePaymentRequired, ESCROW_PROTOCOL_TREASURY, MemoryNonceReplayStore } from "@redditech/x402-solana";
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createProviderHandler, providerMetadata, PROVIDER_RECEIPT_HEADER } from "../src/handler.js";
import { parseProviderConfig, type ProviderConfigFile } from "../src/config.js";
import { EXACT_OFFER_SECONDS, EXACT_SCHEME, MemoryExactJournal, exactRefundInstruction, type ExactJournal } from "../src/exact.js";
import { MPP_CHARGE_RAIL, MPP_MPPX_VERSION, MPP_PAY_KIT_VERSION, isMppAuthorization, readMppCredential, referenceMppChargeDesk, type MppChargeDesk, type MppChargeQuote, type MppSettled, type MppSignatureStatus } from "../src/mpp-charge.js";
import { UpstreamError, type Upstream } from "../src/upstream.js";
import { ata, buyer, buyerKeypair, config, configFile, fakeChain, provider, singleCallHeaders, TOKEN_PROGRAM, USDC, type FakeChain } from "./helpers.js";

pinLaunchRateClock();

const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const PAYMENT_TX = "4".repeat(88);
const RECEIPT = Buffer.from(JSON.stringify({ method: "solana", reference: PAYMENT_TX, status: "success" })).toString("base64url");
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signMessage = (message: Uint8Array) => edSign(null, message, privateKey);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BODY = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(400) }] });
const OTHER_BODY = JSON.stringify({ messages: [{ role: "user", content: "y".repeat(400) }] });
const MPP_ON: Partial<ProviderConfigFile> = { payments: { mppCharge: { enabled: true } } };
const BOTH_ON: Partial<ProviderConfigFile> = { payments: { exact: { enabled: true }, mppCharge: { enabled: true } } };
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A desk that writes the challenge the way the draft lays it out, records what it was asked, and answers as told. It moves nothing. */
function fakeDesk(over: { settle?: MppSettled | Error; challenge?: "none" } = {}) {
  const desk: MppChargeDesk & { events: string[]; quotes: MppChargeQuote[]; settledWith: { authorization: string; quote: MppChargeQuote; payer: string }[]; next: typeof over } = {
    events: [],
    quotes: [],
    settledWith: [],
    next: over,
    terms: () => ({ feePayer: provider.publicKey.toBase58() }),
    async challenge(quote) {
      desk.quotes.push(quote);
      if (desk.next.challenge === "none") return undefined;
      const request = {
        amount: quote.terms.amount.toString(),
        currency: quote.terms.mint,
        recipient: quote.terms.payTo,
        externalId: quote.memo,
        methodDetails: { network: "devnet", decimals: 6, feePayer: true, feePayerKey: quote.terms.feePayer, tokenProgram: quote.tokenProgram, ...(quote.terms.fee > 0n ? { splits: [{ recipient: quote.terms.treasury, amount: quote.terms.fee.toString(), memo: "RAP fee" }] } : {}) },
      };
      return `Payment id="c${desk.quotes.length}", realm="localhost:8787", method="solana", intent="charge", request="${b64url(request)}", description="${quote.description}"`;
    },
    async settle(authorization, quote, payer) {
      desk.events.push("settle");
      desk.settledWith.push({ authorization, quote, payer });
      if (desk.next.settle instanceof Error) throw desk.next.settle;
      return desk.next.settle ?? { ok: true, transaction: PAYMENT_TX, payer, headers: { "payment-receipt": RECEIPT, "x-payment-settlement-signature": PAYMENT_TX } };
    },
  };
  return desk;
}

function setup(options: { chain?: FakeChain; file?: Partial<ProviderConfigFile>; desk?: ReturnType<typeof fakeDesk> | null; journal?: ExactJournal; upstreamError?: Error; replies?: string[] } = {}) {
  const chain = options.chain ?? fakeChain(null);
  const desk = options.desk === null ? undefined : options.desk ?? fakeDesk();
  const clock = { now: NOW };
  const upstream: Upstream & { calls: number } = {
    calls: 0,
    async createChatCompletion() {
      upstream.calls += 1;
      desk?.events.push("model");
      if (options.upstreamError) throw options.upstreamError;
      return { id: "c1", choices: [{ message: { role: "assistant", content: options.replies?.shift() ?? "hello" } }], usage: { prompt_tokens: 120, completion_tokens: 33 } };
    },
  };
  const journal = options.journal ?? new MemoryExactJournal();
  const logs: Record<string, unknown>[] = [];
  const handler = createProviderHandler(config(options.file ?? MPP_ON), { chain, upstream, replayStore: new MemoryNonceReplayStore(), ...(desk ? { mppCharge: desk } : {}), exactJournal: journal, signMessage, now: () => new Date(clock.now), log: (event) => logs.push(event) });
  const call = (headers: Record<string, string> = {}, body = BODY) => handler(new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  return { chain, upstream, call, desk: desk!, journal, handler, clock, logs };
}

type Call = ReturnType<typeof setup>["call"];
interface Challenge {
  id: string;
  realm: string;
  method: string;
  intent: string;
  /** As the header carried it. */
  request: string;
  decoded: { amount: string; currency: string; recipient: string; externalId: string; methodDetails: { feePayer: boolean; feePayerKey: string; splits?: { recipient: string; amount: string; memo: string }[] } };
  description: string;
}

function parseChallenge(header: string | null): Challenge {
  assert.ok(header, "a WWW-Authenticate header");
  assert.match(header, /^Payment /);
  const param = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(header)?.[1] ?? "";
  return { id: param("id"), realm: param("realm"), method: param("method"), intent: param("intent"), request: param("request"), decoded: JSON.parse(Buffer.from(param("request"), "base64url").toString("utf8")) as Challenge["decoded"], description: param("description") };
}

async function challengeFor(call: Call, body = BODY): Promise<Challenge> {
  const response = await call({}, body);
  assert.equal(response.status, 402);
  return parseChallenge(response.headers.get("www-authenticate"));
}

function transferChecked(source: PublicKey, destination: PublicKey, authority: PublicKey, amount: bigint, program: PublicKey = TOKEN_PROGRAM): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(12, 0);
  data.writeBigUInt64LE(amount, 1);
  data.writeUInt8(6, 9);
  return new TransactionInstruction({ programId: program, keys: [{ pubkey: source, isSigner: false, isWritable: true }, { pubkey: USDC, isSigner: false, isWritable: false }, { pubkey: destination, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: true, isWritable: false }], data });
}

/** The buyer's transaction as a stock client builds it: the provider as fee payer, a transfer to the provider and one to the treasury. Unsigned: the desk is a fake. */
function paymentTransaction(challenge: Challenge, over: { source?: PublicKey; authority?: PublicKey; secondAuthority?: PublicKey; instructions?: TransactionInstruction[] } = {}): string {
  const authority = over.authority ?? buyer;
  const source = over.source ?? ata(authority);
  const split = challenge.decoded.methodDetails.splits?.[0];
  const total = BigInt(challenge.decoded.amount);
  const instructions = over.instructions ?? [
    transferChecked(source, ata(provider.publicKey), authority, total - BigInt(split?.amount ?? "0")),
    ...(split ? [transferChecked(over.secondAuthority ? ata(over.secondAuthority) : source, ata(new PublicKey(split.recipient)), over.secondAuthority ?? authority, BigInt(split.amount))] : []),
  ];
  const message = new TransactionMessage({ payerKey: provider.publicKey, recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

function authorization(challenge: Challenge, over: { transaction?: string; payload?: Record<string, unknown>; request?: Partial<Challenge["decoded"]>; method?: string; intent?: string } = {}): string {
  const request = over.request ? b64url({ ...challenge.decoded, ...over.request }) : challenge.request;
  return `Payment ${b64url({ challenge: { id: challenge.id, realm: challenge.realm, method: over.method ?? challenge.method, intent: over.intent ?? challenge.intent, request }, payload: over.payload ?? { type: "transaction", transaction: over.transaction ?? paymentTransaction(challenge) } })}`;
}

const pay = (call: Call, challenge: Challenge, body = BODY, over: Parameters<typeof authorization>[1] = {}) => call({ authorization: authorization(challenge, over) }, body);

async function refusal(response: Response): Promise<{ code: string; message: string; charged?: unknown; reason?: string }> {
  const body = (await response.json()) as { error: { code: string; message: string }; charged?: unknown; reason?: string };
  return { ...body.error, charged: body.charged, ...(body.reason === undefined ? {} : { reason: body.reason }) };
}

test("RAP-MPPCHARGE-S3: one 402 carries the x402 offer and the MPP challenge, at the same fixed price with the RAP fee as a split", async () => {
  const { call, desk } = setup({ file: BOTH_ON });
  const response = await call();
  assert.equal(response.status, 402);
  // An x402-only client reads its own header: RAP escrow first, then exact (the exact settler is not wired in this test, so only escrow shows).
  const accepts = decodePaymentRequired(response.headers.get("payment-required")!)!.accepts;
  assert.ok(accepts.length >= 1);
  assert.equal(accepts.some((entry) => entry.scheme === EXACT_SCHEME), false);
  // An MPP-only client reads its own.
  const challenge = parseChallenge(response.headers.get("www-authenticate"));
  assert.equal(challenge.method, "solana");
  assert.equal(challenge.intent, "charge");
  // The price of the request at its output limit: the least a lock for it may hold.
  assert.equal(challenge.decoded.amount, (accepts[0]!.extra as { minimumLock: string }).minimumLock);
  assert.equal(challenge.decoded.amount, "8724");
  assert.equal(challenge.decoded.currency, USDC.toBase58());
  assert.equal(challenge.decoded.recipient, provider.publicKey.toBase58());
  assert.equal(challenge.decoded.methodDetails.feePayerKey, provider.publicKey.toBase58());
  // The reference that ties a payment to this request: short, and the kit's own.
  assert.match(challenge.decoded.externalId, /^rap1:[A-Za-z0-9_-]{30}$/);
  // 2.5% before 1 April 2027, rounded down, out of the amount.
  const fee = (8724n * 250n) / 10_000n;
  assert.deepEqual(challenge.decoded.methodDetails.splits, [{ recipient: ESCROW_PROTOCOL_TREASURY.toBase58(), amount: fee.toString(), memo: "RAP fee" }]);
  // The buyer's client is told this is not RAP escrow.
  assert.match(challenge.description, /not RAP escrow/);
  // Quoting takes nothing.
  assert.deepEqual(desk.events, []);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("RAP-MPPCHARGE-S3: a provider with MPP charge off, or with no desk, sends no challenge and takes no credential", async () => {
  for (const file of [{}, MPP_ON]) {
    const { call, upstream } = setup({ file, desk: null });
    const unpaid = await call();
    assert.equal(unpaid.status, 402);
    assert.equal(unpaid.headers.get("www-authenticate"), null);
    const paid = await call({ authorization: `Payment ${b64url({ challenge: {}, payload: {} })}` });
    assert.equal(paid.status, 402);
    assert.equal((await refusal(paid)).code, "unsupported_scheme");
    assert.equal(upstream.calls, 0);
  }
  // Off in the config although a desk is wired: still off.
  const off = setup({ file: {} });
  assert.equal((await off.call()).headers.get("www-authenticate"), null);
  assert.deepEqual(off.desk.quotes, []);
});

test("RAP-MPPCHARGE-S3: the metadata names the rail and what it does not carry", () => {
  assert.deepEqual((providerMetadata(config(BOTH_ON)) as { payments?: unknown }).payments, {
    exact: { scheme: "exact", rail: "x402-exact", refundOfUnusedTokens: false, judge: false, rating: false },
    mppCharge: { method: "solana", intent: "charge", rail: "mpp-charge", refundOfUnusedTokens: false, judge: false, rating: false },
  });
  assert.deepEqual((providerMetadata(config(MPP_ON)) as { payments?: unknown }).payments, { mppCharge: { method: "solana", intent: "charge", rail: "mpp-charge", refundOfUnusedTokens: false, judge: false, rating: false } });
  assert.equal((providerMetadata(config()) as { payments?: unknown }).payments, undefined);
});

test("RAP-MPPCHARGE-S1: a paid call takes the payment first, then answers with Payment-Receipt and a signed receipt", async () => {
  const { call, desk, upstream, journal, chain } = setup();
  const challenge = await challengeFor(call);
  const response = await pay(call, challenge);
  assert.equal(response.status, 200);
  // Taken, then the model: never the model on an unconfirmed payment.
  assert.deepEqual(desk.events, ["settle", "model"]);
  assert.equal(upstream.calls, 1);
  // The credential is held to the provider's own terms and the reference it issued, and the payer is the transfer's signer.
  const settled = desk.settledWith[0]!;
  assert.equal(settled.quote.memo, challenge.decoded.externalId);
  assert.equal(settled.quote.terms.amount.toString(), challenge.decoded.amount);
  assert.equal(settled.quote.terms.treasury, ESCROW_PROTOCOL_TREASURY.toBase58());
  assert.equal(settled.payer, buyer.toBase58());
  // pay-kit's own receipt headers go to the buyer's client as they are.
  assert.equal(response.headers.get("payment-receipt"), RECEIPT);
  assert.equal(response.headers.get("x-payment-settlement-signature"), PAYMENT_TX);
  assert.equal(response.headers.get("payment-response"), null);
  const body = (await response.json()) as { choices: unknown[]; reddi: { payment: Record<string, unknown> } };
  const fee = (BigInt(challenge.decoded.amount) * 250n) / 10_000n;
  assert.equal(body.reddi.payment.rail, MPP_CHARGE_RAIL);
  assert.equal(body.reddi.payment.settlement, "direct");
  assert.equal(body.reddi.payment.transaction, PAYMENT_TX);
  assert.equal(body.reddi.payment.refundOfUnusedTokens, false);
  const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as { receipt: { payment: Record<string, unknown>; requestHash: string } };
  const verified = verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58() });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(signed.receipt.requestHash, sha(BODY));
  assert.deepEqual(signed.receipt.payment, { network: "solana-devnet", txSignature: PAYMENT_TX, currency: "USDC", mint: USDC.toBase58(), amount: challenge.decoded.amount, fee: { amount: fee.toString(), treasury: ESCROW_PROTOCOL_TREASURY.toBase58() }, payer: buyer.toBase58(), settlement: "direct" });
  // Recorded as taken before the model ran and as served after: nothing left to send back, and nothing sent by the provider.
  assert.deepEqual(await journal.unfinished(), []);
  assert.equal(chain.sent.length, 0);
});

test("RAP-MPPCHARGE-S2: a credential for another request, an expired one and a used one are refused before anything is sent", async () => {
  const { call, desk, upstream, clock } = setup();
  // Made for one body, shown with another.
  const challenge = await challengeFor(call);
  const moved = await pay(call, challenge, OTHER_BODY);
  assert.equal(moved.status, 402);
  assert.equal((await refusal(moved)).code, "memo_unknown");
  // The refusal quotes the price again, for the body it came with.
  assert.notEqual(parseChallenge(moved.headers.get("www-authenticate")).decoded.externalId, challenge.decoded.externalId);
  // Expired.
  clock.now += (EXACT_OFFER_SECONDS + 1) * 1000;
  const late = await pay(call, challenge);
  assert.equal(late.status, 402);
  assert.equal((await refusal(late)).code, "memo_expired");
  assert.deepEqual(desk.events, []);
  // Used: one payment buys one call.
  const fresh = await challengeFor(call);
  assert.equal((await pay(call, fresh)).status, 200);
  const again = await pay(call, fresh);
  assert.equal(again.status, 409);
  const error = await refusal(again);
  assert.equal(error.code, "memo_spent");
  assert.equal(error.charged, false);
  assert.match(error.message, /one payment buys one call\. Nothing was accepted or charged\.$/);
  assert.deepEqual(desk.events, ["settle", "model"]);
  assert.equal(upstream.calls, 1);
});

test("RAP-MPPCHARGE-S2: a credential that states another amount, token or recipient, or is not a signed transaction, is refused before anything is sent", async () => {
  const { call, desk, upstream } = setup();
  const challenge = await challengeFor(call);
  const cases: [Parameters<typeof authorization>[1], string, string?][] = [
    [{ request: { amount: "1" } }, "amount_mismatch"],
    [{ request: { currency: Keypair.generate().publicKey.toBase58() } }, "asset_mismatch"],
    [{ request: { recipient: buyer.toBase58() } }, "pay_to_mismatch"],
    [{ request: { externalId: "rap1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } }, "memo_unknown"],
    // The buyer sent it itself and shows a signature: this provider is the fee payer and sends it, so that is not taken.
    [{ payload: { type: "signature", signature: PAYMENT_TX } }, "payment_invalid", "push_mode"],
    [{ payload: { type: "transaction", transaction: "AAAA" } }, "payment_invalid", "transaction_unreadable"],
    [{ payload: { type: "transaction" } }, "payment_malformed"],
    [{ method: "tempo" }, "payment_invalid", "not_solana_charge"],
    [{ intent: "session" }, "payment_invalid", "not_solana_charge"],
    // No transfer of the provider's token at all.
    [{ transaction: paymentTransaction(challenge, { instructions: [new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("x") })] }) }, "payment_invalid", "no_transfer"],
    // Paid from an account that is not the signer's own: a refund would have nowhere certain to go.
    [{ transaction: paymentTransaction(challenge, { source: ata(Keypair.generate().publicKey) }) }, "payment_invalid", "not_own_account"],
    // Two payers in one payment.
    [{ transaction: paymentTransaction(challenge, { secondAuthority: Keypair.generate().publicKey }) }, "payment_invalid", "payers_differ"],
  ];
  for (const [over, code, reason] of cases) {
    const response = await pay(call, challenge, BODY, over);
    assert.equal(response.status, 402, code);
    const error = await refusal(response);
    assert.equal(error.code, code);
    if (reason) assert.equal(error.reason, reason);
    assert.equal(error.charged, false);
    assert.match(error.message, /Nothing was accepted or charged\.$/);
    assert.ok(response.headers.get("www-authenticate"), "the price again");
  }
  const unreadable = await call({ authorization: "Payment not-base64-json" });
  assert.equal((await refusal(unreadable)).code, "payment_malformed");
  const long = await call({ authorization: `Payment ${"A".repeat(9_000)}` });
  assert.equal((await refusal(long)).code, "payment_malformed");
  assert.deepEqual(desk.events, []);
  assert.equal(upstream.calls, 0);
});

test("RAP-MPPCHARGE-S2: a payment the desk refuses before sending runs no model and leaves the challenge payable", async () => {
  const desk = fakeDesk({ settle: { ok: false, reason: "Transaction simulation failed", landed: false, sent: false } });
  const { call, upstream, journal, logs } = setup({ desk });
  const challenge = await challengeFor(call);
  const refused = await pay(call, challenge);
  assert.equal(refused.status, 402);
  const error = await refusal(refused);
  assert.equal(error.code, "payment_failed");
  assert.equal(error.charged, false);
  assert.equal(upstream.calls, 0);
  assert.deepEqual(await journal.unfinished(), []);
  assert.equal(logs.some((entry) => entry.event === "exact_settle_failed" && entry.rail === MPP_CHARGE_RAIL), true);
  // Nothing moved, so the same challenge can still be paid.
  desk.next = {};
  assert.equal((await pay(call, challenge)).status, 200);
});

test("RAP-MPPCHARGE-S2: transactions that fail after they were sent withdraw the challenge for the hour", async () => {
  const desk = fakeDesk({ settle: { ok: false, reason: "transaction_failed", landed: false, sent: true, transaction: PAYMENT_TX } });
  const { call, upstream } = setup({ desk, file: { payments: { mppCharge: { enabled: true, maxFailedSettlesPerHour: 2 } } } });
  for (let i = 0; i < 2; i += 1) assert.equal((await pay(call, await challengeFor(call))).status, 402);
  // Each one cost the provider a network fee: the offer is gone until the hour passes.
  const quiet = await call();
  assert.equal(quiet.status, 402);
  assert.equal(quiet.headers.get("www-authenticate"), null);
  assert.equal(upstream.calls, 0);
});

test("RAP-MPPCHARGE-S3: a request that carries two payments is refused before either is read", async () => {
  const { call, desk, upstream } = setup({ file: BOTH_ON });
  const challenge = await challengeFor(call);
  const auth = authorization(challenge);
  const withExact = await call({ authorization: auth, "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact" }, payload: { transaction: "AAAA" } })).toString("base64") });
  assert.equal(withExact.status, 400);
  assert.match((await refusal(withExact)).message, /not both\. Nothing was accepted\.$/);
  const withLock = await call({ authorization: auth, ...(await singleCallHeaders(BODY, NOW)) });
  assert.equal(withLock.status, 400);
  const withBudget = await call({ authorization: auth, "x402-budget": "{}" });
  assert.equal(withBudget.status, 400);
  assert.deepEqual(desk.events, []);
  assert.equal(upstream.calls, 0);
  // Any other use of the Authorization header is not a payment and changes nothing.
  const bearer = await call({ authorization: "Bearer abc" });
  assert.equal(bearer.status, 402);
  assert.ok(bearer.headers.get("www-authenticate"));
});

test("RAP-MPPCHARGE-S2: a busy or paused provider does not send the payment", async () => {
  const paused = setup({ file: { ...MPP_ON, pausedCurrencies: ["USDC"] } });
  const unpaid = await paused.call();
  // Paused: no challenge at all.
  assert.equal(unpaid.headers.get("www-authenticate"), null);
  assert.deepEqual(paused.desk.events, []);
});

test("RAP-MPPCHARGE-S4: a payment that confirmed and a model that then failed: the whole amount goes back", async () => {
  const { call, desk, chain, journal, upstream } = setup({ upstreamError: new UpstreamError("down", 500) });
  const challenge = await challengeFor(call);
  const response = await pay(call, challenge);
  assert.equal(response.status, 502);
  assert.deepEqual(desk.events, ["settle", "model"]);
  assert.equal(upstream.calls, 1);
  const error = (await response.json()) as { error: { code: string; message: string }; charged: boolean; paymentTransaction: string; refundSignature: string };
  assert.equal(error.error.code, "model_unavailable");
  assert.equal(error.charged, false);
  assert.equal(error.paymentTransaction, PAYMENT_TX);
  assert.match(error.error.message, /sent back in full/);
  assert.ok(error.refundSignature);
  // No receipt for a call that was not served.
  assert.equal(response.headers.get("payment-receipt"), null);
  // One transfer of the whole amount, fee included, from the provider back to the payer's own token account.
  assert.equal(chain.sent.length, 1);
  const expected = exactRefundInstruction({ provider: provider.publicKey, payer: buyer, mint: USDC, tokenProgram: TOKEN_PROGRAM, decimals: 6, amount: BigInt(challenge.decoded.amount) });
  assert.deepEqual(chain.sent[0]![0]!.data, expected.data);
  assert.deepEqual(chain.sent[0]![0]!.keys.map((key) => key.pubkey.toBase58()), expected.keys.map((key) => key.pubkey.toBase58()));
  assert.deepEqual(await journal.unfinished(), []);
});

test("RAP-MPPCHARGE-S4: a payment sent and not seen to land runs no model, is looked at again, and goes back if it landed", async () => {
  const desk = fakeDesk({ settle: { ok: false, reason: "settlement_pending", landed: "unknown", sent: true, transaction: PAYMENT_TX } });
  const { call, upstream, handler, chain, journal } = setup({ desk });
  const challenge = await challengeFor(call);
  const response = await pay(call, challenge);
  assert.equal(response.status, 502);
  const error = (await response.json()) as { error: { code: string }; charged: unknown; transaction: string };
  assert.equal(error.error.code, "payment_unconfirmed");
  assert.equal(error.charged, "unknown");
  assert.equal(error.transaction, PAYMENT_TX);
  assert.equal(upstream.calls, 0);
  // Written down with its rail, for the operator and for the next look.
  const held = await journal.unfinished();
  assert.equal(held.length, 1);
  assert.equal(held[0]!.status, "unconfirmed");
  assert.equal(held[0]!.rail, MPP_CHARGE_RAIL);
  assert.equal(held[0]!.payer, buyer.toBase58());
  // The challenge stays spent while the payment is unknown.
  assert.equal((await pay(call, challenge)).status, 409);
  assert.deepEqual(await handler.reconcileExact(), [{ memo: challenge.decoded.externalId, status: "pending" }]);
  assert.equal(chain.sent.length, 0);
  // It landed after all: its call never ran, so the whole amount goes back. The desk is asked with the same credential, which it looks up and never sends twice.
  desk.next = {};
  assert.deepEqual(await handler.reconcileExact(), [{ memo: challenge.decoded.externalId, status: "refunded" }]);
  assert.equal(chain.sent.length, 1);
  assert.equal(new Set(desk.settledWith.map((entry) => entry.authorization)).size, 1);
  assert.deepEqual(await handler.reconcileExact(), []);
  assert.deepEqual(await journal.unfinished(), []);
  assert.equal(upstream.calls, 0);
});

test("RAP-MPPCHARGE-S4: an MPP payment taken before a stop and never answered goes back at the next start", async () => {
  const journal = new MemoryExactJournal();
  journal.record({ memo: "rap1:a", payer: buyer.toBase58(), amount: "8724", mint: USDC.toBase58(), transaction: PAYMENT_TX, status: "paid", rail: MPP_CHARGE_RAIL, atMs: NOW });
  const { handler, chain } = setup({ journal });
  assert.deepEqual(await handler.refundUnservedExact(), [{ memo: "rap1:a", status: "refunded" }]);
  assert.equal(chain.sent.length, 1);
  assert.deepEqual(await handler.refundUnservedExact(), []);
});

test("config: MPP charge is off by default and bounded like exact", () => {
  assert.deepEqual(config().mppCharge, { enabled: false, maxFailedSettlesPerHour: 20 });
  assert.deepEqual(config({ payments: { mppCharge: { enabled: true, maxFailedSettlesPerHour: 3 } } }).mppCharge, { enabled: true, maxFailedSettlesPerHour: 3 });
  const errors = (file: Partial<ProviderConfigFile>) => {
    const parsed = parseProviderConfig(configFile(file), {});
    return parsed.ok ? [] : parsed.errors;
  };
  assert.deepEqual(errors({ payments: { mppCharge: { enabled: "yes" as unknown as boolean } } }), ["payments.mppCharge.enabled: must be true or false"]);
  assert.deepEqual(errors({ payments: { mppCharge: { enabled: true, maxFailedSettlesPerHour: 0 } } }), ["payments.mppCharge.maxFailedSettlesPerHour: must be a whole number from 1 to 1000"]);
  assert.deepEqual(errors({ payments: { mppCharge: [] as unknown as { enabled: boolean } } }), ["payments.mppCharge: must be an object"]);
});

test("readMppCredential: names the payer of a stock client's transaction and reads nothing it should not", () => {
  assert.equal(isMppAuthorization("Payment abc"), true);
  assert.equal(isMppAuthorization("payment abc"), true);
  assert.equal(isMppAuthorization("Bearer abc"), false);
  assert.equal(isMppAuthorization("Paymentabc"), false);
  assert.equal(isMppAuthorization(null), false);
  const challenge: Challenge = { id: "c", realm: "r", method: "solana", intent: "charge", request: "", description: "", decoded: { amount: "1000", currency: USDC.toBase58(), recipient: provider.publicKey.toBase58(), externalId: "rap1:x", methodDetails: { feePayer: true, feePayerKey: provider.publicKey.toBase58(), splits: [{ recipient: ESCROW_PROTOCOL_TREASURY.toBase58(), amount: "25", memo: "RAP fee" }] } } };
  challenge.request = b64url(challenge.decoded);
  const expect = { mint: USDC.toBase58(), tokenProgram: TOKEN_PROGRAM.toBase58() };
  const read = readMppCredential(authorization(challenge), expect);
  assert.deepEqual(read, { ok: true, view: { method: "solana", intent: "charge", amount: "1000", currency: USDC.toBase58(), recipient: provider.publicKey.toBase58(), externalId: "rap1:x", payer: buyer.toBase58() } });
  // The request as an object instead of base64url text reads the same.
  const inline = `Payment ${b64url({ challenge: { id: "c", method: "solana", intent: "charge", request: challenge.decoded }, payload: { type: "transaction", transaction: paymentTransaction(challenge) } })}`;
  assert.equal(readMppCredential(inline, expect).ok, true);
  // A transfer under another token program is not this provider's token.
  const otherProgram = paymentTransaction(challenge, { instructions: [transferChecked(ata(buyer), ata(provider.publicKey), buyer, 1000n, Keypair.generate().publicKey)] });
  assert.deepEqual(readMppCredential(authorization(challenge, { transaction: otherProgram }), expect), { ok: false, reason: "no_transfer" });
  void buyerKeypair;
});

/** A JSON-RPC node that answers a blockhash and records every method it is asked. Nothing it is sent goes anywhere. */
async function fakeRpc() {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: unknown; method: string } | { id: unknown; method: string }[];
      const answer = (call: { id: unknown; method: string }) => {
        methods.push(call.method);
        const result = call.method === "getLatestBlockhash" ? { context: { slot: 1 }, value: { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 100 } } : null;
        return call.method === "getLatestBlockhash" ? { jsonrpc: "2.0", id: call.id, result } : { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "not offered by this test node" } };
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, methods, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("the pay-kit desk: the pinned packages write a challenge that carries the price, the fee split and the reference, and a bad credential is refused unsent", async () => {
  const rpc = await fakeRpc();
  try {
    const statuses: string[] = [];
    const desk = await referenceMppChargeDesk({
      secretKey: provider.secretKey,
      rpcUrl: rpc.url,
      network: "devnet",
      publicUrl: "http://localhost:8787",
      offerSeconds: EXACT_OFFER_SECONDS,
      signatureStatus: async (signature): Promise<MppSignatureStatus> => {
        statuses.push(signature);
        return "missing";
      },
    });
    assert.equal(desk.terms().feePayer, provider.publicKey.toBase58());
    const quote: MppChargeQuote = {
      terms: { caip2: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", mint: USDC.toBase58(), payTo: provider.publicKey.toBase58(), amount: 8724n, fee: 218n, treasury: ESCROW_PROTOCOL_TREASURY.toBase58(), feePayer: provider.publicKey.toBase58() },
      memo: "rap1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      tokenProgram: TOKEN_PROGRAM.toBase58(),
      description: "one call, paid directly (not RAP escrow)",
    };
    const header = await desk.challenge(quote);
    const challenge = parseChallenge(header ?? null);
    assert.equal(challenge.method, "solana");
    assert.equal(challenge.intent, "charge");
    assert.equal(challenge.realm, "localhost:8787");
    assert.equal(challenge.decoded.amount, "8724");
    assert.equal(challenge.decoded.currency, USDC.toBase58());
    assert.equal(challenge.decoded.recipient, provider.publicKey.toBase58());
    assert.equal(challenge.decoded.externalId, quote.memo);
    assert.equal(challenge.decoded.methodDetails.feePayer, true);
    assert.equal(challenge.decoded.methodDetails.feePayerKey, provider.publicKey.toBase58());
    assert.deepEqual(challenge.decoded.methodDetails.splits, [{ amount: "218", memo: "RAP fee", recipient: ESCROW_PROTOCOL_TREASURY.toBase58() }]);
    // No fee leg when the fee rounds to nothing.
    const small = parseChallenge((await desk.challenge({ ...quote, terms: { ...quote.terms, amount: 10n, fee: 0n } })) ?? null);
    assert.equal(small.decoded.methodDetails.splits, undefined);

    // The kit's own reading of that challenge's credential agrees with what it asked for.
    const good = authorization(challenge);
    const read = readMppCredential(good, { mint: USDC.toBase58(), tokenProgram: TOKEN_PROGRAM.toBase58() });
    assert.equal(read.ok && read.view.externalId, quote.memo);

    // A credential whose transaction pays nothing, and one that is not this provider's challenge: both refused, with nothing sent to the node.
    const before = rpc.methods.length;
    const empty = paymentTransaction(challenge, { instructions: [new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("x") })] });
    for (const credential of [authorization(challenge, { transaction: empty }), authorization({ ...challenge, id: "forged" }), authorization(challenge, { request: { amount: "1" } })]) {
      const settled = await desk.settle(credential, quote, buyer.toBase58());
      assert.equal(settled.ok, false);
      assert.deepEqual({ landed: (settled as { landed: unknown }).landed, sent: (settled as { sent: unknown }).sent }, { landed: false, sent: false });
    }
    assert.deepEqual(rpc.methods.slice(before).filter((method) => method === "sendTransaction"), []);
    // Nothing was sent, so the chain was never asked about a signature.
    assert.deepEqual(statuses, []);
  } finally {
    await rpc.close();
  }
});

test("the pay-kit desk: the versions it loads are the ones the package names", async () => {
  const manifest = (await import("node:fs")).readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const parsed = JSON.parse(manifest) as { peerDependencies: Record<string, string>; devDependencies: Record<string, string>; peerDependenciesMeta: Record<string, { optional: boolean }> };
  assert.equal(parsed.peerDependencies["@solana/pay-kit"], MPP_PAY_KIT_VERSION);
  assert.equal(parsed.peerDependencies.mppx, MPP_MPPX_VERSION);
  assert.equal(parsed.devDependencies["@solana/pay-kit"], MPP_PAY_KIT_VERSION);
  assert.equal(parsed.devDependencies.mppx, MPP_MPPX_VERSION);
  assert.deepEqual(parsed.peerDependenciesMeta, { "@solana/pay-kit": { optional: true }, mppx: { optional: true } });
});

// A decision provider (#1420) with MPP charge switched on: one decision at its fixed price.
const DECIDER = { decision: { answers: ["spam", "not_spam"] }, price: { currency: "USDC", perDecision: "0.0002" }, budgets: { enabled: true }, payments: { mppCharge: { enabled: true } } } as Partial<ProviderConfigFile>;
const ASK = JSON.stringify({ input: "WIN A FREE CRUISE, click now" });

test("RAP-MPPCHARGE-S1: a decision provider challenges for one decision and answers a paid one in the declared shape", async () => {
  const { call } = setup({ file: DECIDER, replies: ["spam"] });
  const unpaid = await call({}, ASK);
  assert.equal(unpaid.status, 402);
  // No lock is offered: the old RAP header is absent and PAYMENT-REQUIRED lists no scheme.
  assert.equal(unpaid.headers.get("x402-request"), null);
  const challenge = parseChallenge(unpaid.headers.get("www-authenticate"));
  assert.equal(challenge.decoded.amount, "200");
  assert.match(challenge.description, /one decision/);
  const response = await pay(call, challenge, ASK);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { reddi: { decision: { answer: string }; payment: Record<string, unknown> } };
  assert.equal(body.reddi.decision.answer, "spam");
  assert.equal(body.reddi.payment.rail, "mpp-charge");
  assert.equal(body.reddi.payment.charged, "0.0002");
});

test("RAP-MPPCHARGE-S3: a paid decision whose answer is not a declared one is sent back in full", async () => {
  const { call, chain } = setup({ file: DECIDER, replies: ["maybe", "perhaps"] });
  const response = await pay(call, await challengeFor(call, ASK), ASK);
  assert.equal(response.status, 502);
  const body = await refusal(response);
  assert.equal(body.code, "decision_invalid");
  assert.equal(body.charged, false);
  assert.equal(chain.sent.length, 1);
});
