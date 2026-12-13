import { pinLaunchRateClock } from "./launch-clock.js";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import test from "node:test";
import { verifyReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import {
  decodePaymentRequired,
  decodePaymentResponse,
  ESCROW_PROTOCOL_TREASURY,
  MemoryNonceReplayStore,
  RAP_ESCROW_SCHEME,
  SESSION_DELEGATION_HEADER,
  SESSION_SIGNATURE_HEADER,
  type X402V2Requirements,
} from "@redditech/x402-solana";
import { Keypair } from "@solana/web3.js";
import { createProviderHandler, providerMetadata, PROVIDER_RECEIPT_HEADER } from "../src/handler.js";
import type { ProviderConfigFile } from "../src/config.js";
import type { Upstream } from "../src/upstream.js";
import { buyer, config, escrowAddress, fakeChain, NONCE, paymentHeader, provider, SETTLE_SIGNATURE, singleCallHeaders, USDC, type FakeChain } from "./helpers.js";

pinLaunchRateClock();

const DEVNET_CAIP2 = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signMessage = (message: Uint8Array) => edSign(null, message, privateKey);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BODY = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(400) }] });

function setup(options: { chain?: FakeChain; file?: Partial<ProviderConfigFile> } = {}) {
  const chain = options.chain ?? fakeChain();
  const upstream: Upstream & { calls: number } = {
    calls: 0,
    async createChatCompletion() {
      upstream.calls += 1;
      return { id: "c1", choices: [{ message: { role: "assistant", content: "hello" } }], usage: { prompt_tokens: 120, completion_tokens: 333 } };
    },
  };
  const handler = createProviderHandler(config(options.file ?? {}), { chain, upstream, replayStore: new MemoryNonceReplayStore(), signMessage, now: () => new Date(NOW), log: () => undefined });
  const call = (headers: Record<string, string> = {}, body = BODY) => handler(new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  return { chain, upstream, call };
}

/** What a version 2 client is offered for `body`. */
async function offered(call: ReturnType<typeof setup>["call"], body = BODY): Promise<X402V2Requirements> {
  const response = await call({}, body);
  return decodePaymentRequired(response.headers.get("payment-required")!)!.accepts[0]!;
}

/** The PAYMENT-SIGNATURE a version 2 client sends for the fixture lock, signed for `signedBody`. */
async function paymentSignature(accepted: X402V2Requirements, over: { signedBody?: string; envelope?: Record<string, unknown>; payload?: Record<string, unknown>; signer?: Keypair } = {}): Promise<string> {
  const auth = await singleCallHeaders(over.signedBody ?? BODY, NOW, ...(over.signer ? [over.signer] : []));
  const payload = { escrow: escrowAddress().toBase58(), payer: buyer.toBase58(), nonce: NONCE, delegation: auth[SESSION_DELEGATION_HEADER], signature: auth[SESSION_SIGNATURE_HEADER], ...over.payload };
  return Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "http://localhost:8787/v1/chat/completions" }, accepted, payload, ...over.envelope })).toString("base64");
}

test("RAP-X402V2-S1: the 402 carries a version 2 PAYMENT-REQUIRED beside the offer RAP clients read", async () => {
  const { call, chain } = setup();
  const response = await call();
  assert.equal(response.status, 402);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = (await response.json()) as { error: { code: string }; metered: Record<string, unknown> };
  assert.equal(body.error.code, "payment_required");
  assert.deepEqual(JSON.parse(response.headers.get("x402-request")!), body.metered, "the RAP offer header is unchanged");
  const header = response.headers.get("payment-required")!;
  assert.ok(header.length < 1024, `the header stays small: ${header.length}`);
  assert.deepEqual(decodePaymentRequired(header), {
    x402Version: 2,
    resource: { url: "http://localhost:8787/v1/chat/completions", description: "Test provider", mimeType: "application/json" },
    accepts: [{
      scheme: "rap-escrow",
      network: DEVNET_CAIP2,
      asset: USDC.toBase58(),
      amount: "15600",
      payTo: provider.publicKey.toBase58(),
      maxTimeoutSeconds: 60,
      extra: { escrowProgramId: "DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu", minimumLock: "8724", requestHash: sha(BODY), currency: "USDC", inputPerMillion: "3", outputPerMillion: "15", maxOutputTokens: 500 },
    }],
  });
  assert.equal(chain.sent.length, 0);
  assert.equal(providerMetadata(config()).caip2, DEVNET_CAIP2);
});

test("RAP-X402V2-S2: a PAYMENT-SIGNATURE call is answered, settled once and gets PAYMENT-RESPONSE and the same receipt", async () => {
  const { call, chain, upstream } = setup();
  const response = await call({ "payment-signature": await paymentSignature(await offered(call)) });
  assert.equal(response.status, 200);
  const responseText = await response.text();
  const body = JSON.parse(responseText) as { reddi: { metered: Record<string, unknown> } };
  assert.equal(body.reddi.metered.settleSignature, SETTLE_SIGNATURE);
  assert.equal(body.reddi.metered.charged, "0.005355");
  assert.deepEqual(decodePaymentResponse(response.headers.get("payment-response")!), {
    success: true,
    transaction: SETTLE_SIGNATURE,
    network: DEVNET_CAIP2,
    payer: buyer.toBase58(),
    amount: "5355",
    extra: { settlement: "metered-escrow", charged: "0.005355", refund: "0.014645", fee: "0.000133", currency: "USDC" },
  });
  assert.equal(upstream.calls, 1);
  assert.equal(chain.sent.length, 1, "one settle");
  const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8"));
  const verified = verifyReddiReceiptV2(signed, {
    providerId: provider.publicKey.toBase58(),
    requestHash: sha(BODY),
    responseHash: sha(responseText),
    payment: { network: "solana-devnet", txSignature: SETTLE_SIGNATURE, currency: "USDC", mint: USDC.toBase58(), amount: "5355", payer: buyer.toBase58(), settlement: "metered-escrow", fee: { amount: "133", treasury: ESCROW_PROTOCOL_TREASURY.toBase58() } },
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
});

test("RAP-X402V2-S3: a payment that does not match the offer is refused before anything is read, with a fresh PAYMENT-REQUIRED", async () => {
  const cases: [string, (accepted: X402V2Requirements) => Promise<string>][] = [
    ["unsupported_scheme", (a) => paymentSignature({ ...a, scheme: "exact" })],
    ["network_mismatch", (a) => paymentSignature({ ...a, network: MAINNET_CAIP2 })],
    ["asset_mismatch", (a) => paymentSignature({ ...a, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" })],
    ["pay_to_mismatch", (a) => paymentSignature({ ...a, payTo: buyer.toBase58() })],
    ["unsupported_x402_version", (a) => paymentSignature(a, { envelope: { x402Version: 1 } })],
    ["payment_malformed", (a) => paymentSignature(a, { payload: { nonce: "nope" } })],
    ["payment_malformed", async () => "not a payment"],
    ["payment_malformed", async () => "A".repeat(9000)],
  ];
  for (const [code, make] of cases) {
    const { call, chain, upstream } = setup();
    let reads = 0;
    const accepted = await offered(call);
    const readAccount = chain.readAccount;
    chain.readAccount = async (address) => {
      reads += 1;
      return readAccount(address);
    };
    const response = await call({ "payment-signature": await make(accepted) });
    assert.equal(response.status, 402, code);
    const body = (await response.json()) as { error: { code: string; message: string }; charged: boolean; metered: unknown };
    assert.equal(body.error.code, code);
    assert.equal(body.charged, false, code);
    assert.match(body.error.message, /Nothing was accepted or charged\.$/);
    const fresh = decodePaymentRequired(response.headers.get("payment-required")!)!;
    assert.equal(fresh.error, code);
    assert.deepEqual(fresh.accepts[0], accepted, "the fresh offer is the one an unpaid call gets");
    assert.equal(response.headers.get("payment-response"), null);
    assert.equal(reads, 0, `${code}: no account was read`);
    assert.equal(upstream.calls, 0, code);
    assert.equal(chain.sent.length, 0, code);
  }
});

test("RAP-X402V2-S3: a lock below the minimum is refused with the reason, nothing charged, and a fresh PAYMENT-REQUIRED", async () => {
  const { call, chain, upstream } = setup({ chain: fakeChain({ amount: 100n }) });
  const response = await call({ "payment-signature": await paymentSignature(await offered(call)) });
  assert.equal(response.status, 402);
  const body = (await response.json()) as { error: { code: string }; charged: boolean };
  assert.equal(body.charged, false);
  const fresh = decodePaymentRequired(response.headers.get("payment-required")!)!;
  assert.equal(fresh.error, body.error.code);
  assert.equal(fresh.accepts[0]!.scheme, RAP_ESCROW_SCHEME);
  assert.deepEqual(decodePaymentResponse(response.headers.get("payment-response")!), { success: false, errorReason: body.error.code, transaction: "", network: DEVNET_CAIP2, payer: buyer.toBase58() });
  assert.equal(upstream.calls, 0);
  assert.equal(chain.sent.length, 0);
});

test("a version 2 payment signed for another body, or by another key, is refused and nothing is charged", async () => {
  for (const over of [{ signedBody: `${BODY} ` }, { signer: Keypair.generate() }]) {
    const { call, chain, upstream } = setup();
    const response = await call({ "payment-signature": await paymentSignature(await offered(call), over) });
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { charged: boolean }).charged, false);
    assert.equal(decodePaymentResponse(response.headers.get("payment-response")!)!.success, false);
    assert.equal(upstream.calls, 0);
    assert.equal(chain.sent.length, 0);
  }
});

test("a version 2 payment naming an escrow that is not the payer's and nonce's is refused", async () => {
  const { call, chain, upstream } = setup();
  const response = await call({ "payment-signature": await paymentSignature(await offered(call), { payload: { escrow: Keypair.generate().publicKey.toBase58() } }) });
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "invalid_receipt");
  assert.equal(upstream.calls, 0);
  assert.equal(chain.sent.length, 0);
});

test("RAP-X402V2-S4: a call paid with x402-payment is answered as before, with no version 2 headers", async () => {
  const { call, chain } = setup();
  const response = await call({ "x402-payment": paymentHeader(), ...(await singleCallHeaders(BODY, NOW)) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("payment-response"), null);
  assert.equal(response.headers.get("payment-required"), null);
  assert.ok(response.headers.get(PROVIDER_RECEIPT_HEADER));
  assert.equal(chain.sent.length, 1);
});

test("RAP-X402V2-S5: PAYMENT-SIGNATURE beside any RAP payment header is refused and nothing is accepted", async () => {
  const auth = await singleCallHeaders(BODY, NOW);
  const others: Record<string, string>[] = [
    { "x402-payment": paymentHeader() },
    { "x-payment": paymentHeader() },
    { [SESSION_DELEGATION_HEADER]: auth[SESSION_DELEGATION_HEADER]! },
    { [SESSION_SIGNATURE_HEADER]: auth[SESSION_SIGNATURE_HEADER]! },
    { "x402-session-sequence": "1" },
    { "x402-session": "close" },
    { "x402-budget": "anything" },
    { "x402-budget-signature": "anything" },
    { "x402-budget-reserve": "anything" },
  ];
  for (const other of others) {
    const { call, chain, upstream } = setup();
    const response = await call({ "payment-signature": await paymentSignature(await offered(call)), ...other });
    assert.equal(response.status, 400, Object.keys(other)[0]);
    const body = (await response.json()) as { error: { code: string }; charged: boolean };
    assert.equal(body.error.code, "invalid_request");
    assert.equal(body.charged, false);
    assert.equal(upstream.calls, 0);
    assert.equal(chain.sent.length, 0);
    // The lock was not used up: the same payment alone is then served.
    assert.equal((await call({ "payment-signature": await paymentSignature(await offered(call)) })).status, 200, Object.keys(other)[0]);
  }
});

test("RAP-X402V2-S5: one lock is accepted once, whichever header names it", async () => {
  const v2 = async (call: ReturnType<typeof setup>["call"]) => ({ "payment-signature": await paymentSignature(await offered(call)) });
  const rap = async () => ({ "x402-payment": paymentHeader(), ...(await singleCallHeaders(BODY, NOW)) });
  for (const [first, second] of [[v2, v2], [v2, rap], [rap, v2]] as const) {
    const { call, chain, upstream } = setup();
    assert.equal((await call(await first(call))).status, 200);
    const again = await call(await second(call));
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { error: { code: string } }).error.code, "duplicate_nonce");
    assert.equal(upstream.calls, 1);
    assert.equal(chain.sent.length, 1, "one settle");
  }
});

test("a provider paid from Budgets only offers no version 2 lock and takes none", async () => {
  const { call, chain, upstream } = setup({ file: { decision: { answers: ["spam", "not_spam"], typicalLatencyMs: 300 }, price: { currency: "USDC", perDecision: "0.0002" }, budgets: { enabled: true } } as Partial<ProviderConfigFile> });
  const unpaid = await call();
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.headers.get("payment-required"), null);
  const paid = await call({ "payment-signature": await paymentSignature({ scheme: "rap-escrow", network: DEVNET_CAIP2, asset: USDC.toBase58(), amount: "1", payTo: provider.publicKey.toBase58(), maxTimeoutSeconds: 60, extra: {} }) });
  assert.equal(paid.status, 402);
  assert.equal(((await paid.json()) as { error: { code: string } }).error.code, "budget_required");
  assert.equal(paid.headers.get("payment-required"), null);
  assert.equal(upstream.calls, 0);
  assert.equal(chain.sent.length, 0);
});
