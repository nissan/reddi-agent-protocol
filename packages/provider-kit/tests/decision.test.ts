import { pinLaunchRateClock } from "./launch-clock.js";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { MemoryNonceReplayStore, SOLANA_GENESIS_HASHES } from "@redditech/x402-solana";
import { reservationAddress } from "@redditech/x402-solana/budget";
import { budgetRequestHeaders } from "@redditech/x402-solana/budget-provider";
import { adlPricePerUnit, checkAdlConformance, formatAdlDocument, parseAdlDocument, providerTermsFromAdl } from "@redditech/agent-protocol/adl";
import { verifyReddiReceiptV2, type SignedReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import { createProviderHandler, PROVIDER_RECEIPT_HEADER, providerMetadata } from "../src/handler.js";
import { providerAdl } from "../src/adl.js";
import { upstreamFor } from "../src/server.js";
import { MemoryBudgetSliceStore } from "../src/budgets.js";
import { parseProviderConfig, priceSummary } from "../src/config.js";
import { decisionSchemaProblems, meetsDecisionSchema, parseDecisionConfig, perDecisionToOutputPerMillion, readDecision, type DecisionConfig } from "../src/decision.js";
import { createMockUpstream, createSystemOneUpstream, UpstreamError, type DecideRequest, type Upstream, type UpstreamRequest } from "../src/upstream.js";
import { ata, config, configFile, CURRENT_SLOT, fakeChain, paymentHeader, PROGRAM, provider, USDC, type FakeChain } from "./helpers.js";

pinLaunchRateClock();

const pkcs8 = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signer = (k: Keypair) => (message: Uint8Array) => new Uint8Array(edSign(null, Buffer.from(message), pkcs8(k)));
const disc = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);

const payer = Keypair.generate().publicKey;
const spender = Keypair.generate();
const budgetKey = Keypair.generate().publicKey;
const CREATED = CURRENT_SLOT - 1_000n;
const GENESIS = SOLANA_GENESIS_HASHES["solana-devnet"];
const URL = "http://localhost:8787/v1/chat/completions";
/** 0.0002 USDC a decision. */
const PRICE = 200n;

function budgetBytes(): Uint8Array {
  const data = Buffer.alloc(349);
  disc("account:Budget").copy(data, 0);
  payer.toBuffer().copy(data, 8);
  spender.publicKey.toBuffer().copy(data, 40);
  USDC.toBuffer().copy(data, 104);
  data.writeBigUInt64LE(CREATED, 152);
  data.writeBigUInt64LE(648_000n, 160);
  data.writeBigUInt64LE(216_000n, 168);
  data.writeBigUInt64LE(648_000n, 176);
  data.writeBigUInt64LE(50_000_000n, 184);
  data.writeBigUInt64LE(50_000_000n, 192);
  return data;
}
function reservationBytes(reserved: bigint): Uint8Array {
  const data = Buffer.alloc(147);
  disc("account:Reservation").copy(data, 0);
  budgetKey.toBuffer().copy(data, 8);
  data.writeBigUInt64LE(CREATED, 40);
  provider.publicKey.toBuffer().copy(data, 48);
  ata(provider.publicKey).toBuffer().copy(data, 80);
  data.writeBigUInt64LE(reserved, 112);
  return data;
}
const reservationKey = reservationAddress(budgetKey, provider.publicKey, PROGRAM);

const spamCheck = { decision: { answers: ["spam", "not_spam"], typicalLatencyMs: 300 }, price: { currency: "USDC", perDecision: "0.0002" }, budgets: { enabled: true }, capacity: { requestsPerMinute: 600 } };

function setup(options: { replies?: string[]; file?: Record<string, unknown>; upstream?: Upstream } = {}) {
  const chain = fakeChain(null) as FakeChain;
  chain.accounts.set(budgetKey.toBase58(), { owner: PROGRAM, data: budgetBytes(), lamports: 3_000_000n, executable: false });
  chain.accounts.set(reservationKey.toBase58(), { owner: PROGRAM, data: reservationBytes(1_000_000n), lamports: 1_500_000n, executable: false });
  const requests: UpstreamRequest[] = [];
  // Each model call takes the next reply; with none queued the model answers {"answer":"spam"}.
  const replies: string[] = [...(options.replies ?? [])];
  const upstream: Upstream = options.upstream ?? {
    async createChatCompletion(request) {
      requests.push(request);
      // The usage is large on purpose: a decision is one price whatever the model used.
      return { id: "c", model: "m", choices: [{ message: { role: "assistant", content: replies.shift() ?? '{"answer":"spam"}' } }], usage: { prompt_tokens: 9_000, completion_tokens: 9_000 } };
    },
  };
  const store = new MemoryBudgetSliceStore();
  const cfg = config({ ...spamCheck, ...options.file } as never);
  const handler = createProviderHandler(cfg, { chain, upstream, replayStore: new MemoryNonceReplayStore(), budgetSlices: store, signMessage: (m) => edSign(null, m, pkcs8(provider)), now: () => new Date("2026-12-11T00:00:00.000Z") });
  const call = async (sequence: number, body: string) => {
    const headers = await budgetRequestHeaders({ genesisHash: GENESIS, action: "call", budget: budgetKey, createdSlot: CREATED, provider: provider.publicKey, sequence, body }, signer(spender));
    return handler(new Request(URL, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  };
  return { chain, handler, call, store, requests, replies, cfg };
}

type Served = { choices: { message: { content: string } }[]; usage?: unknown; reddi: { decision: { answer: unknown; decisions: number; attempts: number }; metered: { inputTokens: number; outputTokens: number; budget: { cost: string; cumulativeCost: string } } } };
type Refused = { error: { code: string; message: string }; charged?: boolean; budget?: unknown; decision?: { pricePerDecision: string }; maxInputChars?: number };

test("RAP-TUT-DECISION-S1: 20 inputs from a Budget give 20 answers from the two labels, 20 decisions charged, receipts that verify", async () => {
  // The model answers in the shapes small models really use: the object, a bare label, other capitals, a fence, thinking first.
  const shapes = ['{"answer":"spam"}', "not_spam", '"Spam"', "```json\n{\"answer\": \"not_spam\"}\n```", "<think>looks like an ad</think>\nSPAM."];
  const { call, store, requests, replies } = setup();
  let previous: string | undefined;
  for (let n = 1; n <= 20; n++) {
    replies.push(shapes[(n - 1) % shapes.length]);
    requests.length = 0;
    const response = await call(n, JSON.stringify({ input: `message ${n}: ${"buy now ".repeat(n)}` }));
    assert.equal(response.status, 200, await response.clone().text());
    const text = await response.clone().text();
    const served = JSON.parse(text) as Served;
    const content = JSON.parse(served.choices[0].message.content) as { answer: string };
    assert.ok(["spam", "not_spam"].includes(content.answer), content.answer);
    assert.deepEqual(Object.keys(content), ["answer"]);
    assert.equal(served.reddi.decision.answer, content.answer);
    assert.equal(served.reddi.decision.decisions, 1);
    assert.deepEqual([served.reddi.metered.inputTokens, served.reddi.metered.outputTokens], [0, 1000]);
    assert.equal(served.reddi.metered.budget.cost, "0.0002");
    assert.equal(served.usage, undefined, "the model's own usage is not passed on: a decision is one price");
    const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as SignedReddiReceiptV2;
    const verified = verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58(), budget: { address: budgetKey.toBase58() } });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    const receipt = signed.receipt as unknown as { session: Record<string, string>; responseHash: string };
    assert.equal(receipt.session.sequence, String(n));
    assert.equal(receipt.session.outputTokens, "1000");
    assert.equal(receipt.session.cumulativeCost, (PRICE * BigInt(n)).toString());
    assert.equal(receipt.session.previousReceiptHash, previous);
    assert.equal(receipt.responseHash, createHash("sha256").update(text).digest("hex"));
    previous = (await store.get(budgetKey.toBase58()))?.lastReceiptHash;
    // The model was asked for the declared shape, with a small output limit and no randomness.
    assert.equal(requests.length, 1);
    assert.equal(requests[0].temperature, 0);
    assert.equal(requests[0].max_tokens, 64);
    assert.deepEqual((requests[0].response_format as { json_schema: { schema: { properties: { answer: unknown } } } }).json_schema.schema.properties.answer, { enum: ["spam", "not_spam"] });
    assert.match(requests[0].messages[0].content, /exactly one of: "spam", "not_spam"/);
  }
  assert.equal((await store.get(budgetKey.toBase58()))?.spent, (PRICE * 20n).toString());
});

test("RAP-TUT-DECISION-S2: an answer outside the declared set twice fails with decision_invalid and charges nothing", async () => {
  const { call, store, requests, replies } = setup();
  replies.push("It could be spam, hard to say.", '{"answer":"maybe"}');
  const failed = await call(1, JSON.stringify({ input: "hello" }));
  assert.equal(failed.status, 502);
  const body = (await failed.json()) as Refused;
  assert.equal(body.error.code, "decision_invalid");
  assert.equal(body.charged, false);
  assert.equal(failed.headers.get(PROVIDER_RECEIPT_HEADER), null);
  assert.equal(requests.length, 2, "the model is asked once more, and no more");
  assert.match(requests[1].messages.at(-1)!.content, /did not fit/);
  const slice = await store.get(budgetKey.toBase58());
  assert.ok(!slice || slice.spent === "0", "nothing was recorded against the slice");
  // The same call number is free to be sent again, and is charged once when it fits.
  const again = await call(1, JSON.stringify({ input: "hello" }));
  assert.equal(again.status, 200, await again.clone().text());
  assert.equal((await store.get(budgetKey.toBase58()))?.spent, PRICE.toString());
});

test("one answer that does not fit is asked again, and the call is charged one decision", async () => {
  const { call, store, requests, replies } = setup();
  replies.push("Sure! Here is my analysis.", "not_spam");
  const response = await call(1, JSON.stringify({ messages: [{ role: "user", content: "lunch at 12?" }] }));
  assert.equal(response.status, 200);
  const served = (await response.json()) as Served;
  assert.equal(served.reddi.decision.answer, "not_spam");
  assert.equal(served.reddi.decision.attempts, 2);
  assert.equal(requests.length, 2);
  assert.equal((await store.get(budgetKey.toBase58()))?.spent, PRICE.toString());
});

test("RAP-TUT-DECISION-S3: the ADL and the public metadata state the unit, the price of a decision and the allowed answers", async () => {
  const { cfg, handler } = setup();
  const document = providerAdl(cfg);
  assert.equal(checkAdlConformance(document, { requestedLevel: 3 }).status, "pass");
  const parsed = parseAdlDocument(formatAdlDocument(document));
  assert.ok(parsed.ok);
  const read = providerTermsFromAdl(parsed.document);
  assert.ok(read.ok);
  assert.deepEqual(read.terms.price, { per: "token", inputPerMillion: "0", outputPerMillion: "0.2", maxPerCall: "0.0002", outputUnit: { unit: "decision", tokensPerUnit: "1000" } });
  assert.equal(adlPricePerUnit(read.terms.price), "0.0002");
  assert.deepEqual(read.terms.decision, { answerSchema: { type: "object", additionalProperties: false, required: ["answer"], properties: { answer: { enum: ["spam", "not_spam"] } } }, latencyBudget: "300ms" });
  assert.ok(read.terms.budget, "it says it takes Budgets");
  // The same, served without a paid call.
  const served = await handler(new Request("http://localhost:8787/.well-known/adl.yaml"));
  assert.equal(served.status, 200);
  assert.match(await served.text(), /unit: decision/);
  const metadata = providerMetadata(cfg) as { pricing: { settlement: string; outputUnit: unknown }; decision: Record<string, unknown> };
  assert.equal(metadata.pricing.settlement, "budget");
  assert.deepEqual(metadata.pricing.outputUnit, { unit: "decision", tokensPerUnit: "1000" });
  assert.equal(metadata.decision.pricePerDecision, "0.0002");
  assert.deepEqual(metadata.decision.answers, { type: "labels", labels: ["spam", "not_spam"] });
  assert.equal(metadata.decision.maxInputChars, 2000);
  assert.equal(metadata.decision.typicalLatencyMs, 300);
  assert.equal(metadata.decision.decisionsPerMinute, 600);
});

test("RAP-TUT-DECISION-S4: a per-call lock is answered with budget_required, and nothing is read, locked or asked of the model", async () => {
  const { handler, chain, requests } = setup();
  const reads = { n: 0 };
  const readAccount = chain.readAccount.bind(chain);
  chain.readAccount = async (address) => { reads.n += 1; return readAccount(address); };
  const body = JSON.stringify({ input: "hello" });
  const locked = await handler(new Request(URL, { method: "POST", headers: { "x402-payment": paymentHeader() }, body }));
  assert.equal(locked.status, 402);
  const refused = (await locked.json()) as Refused & { metered?: unknown };
  assert.equal(refused.error.code, "budget_required");
  assert.equal(refused.charged, false);
  assert.equal(refused.metered, undefined, "no lock is offered");
  assert.ok(refused.budget, "a Budget slice is offered instead");
  assert.equal(refused.decision?.pricePerDecision, "0.0002");
  assert.equal(locked.headers.get("x402-request"), null);
  // With no payment at all, the offer is a Budget slice only.
  const bare = await handler(new Request(URL, { method: "POST", body }));
  assert.equal(bare.status, 402);
  const offer = (await bare.json()) as Refused & { metered?: unknown };
  assert.equal(offer.error.code, "payment_required");
  assert.equal(offer.metered, undefined);
  assert.ok(offer.budget);
  assert.deepEqual([reads.n, chain.sent.length, requests.length], [0, 0, 0]);
});

test("RAP-TUT-DECISION-S5: input over the declared limit is refused before anything is asked or charged", async () => {
  const { call, handler, store, requests } = setup({ file: { decision: { answers: ["spam", "not_spam"], maxInputChars: 50 } } });
  const long = JSON.stringify({ input: "x".repeat(51) });
  for (const response of [await handler(new Request(URL, { method: "POST", body: long })), await call(1, long), await call(1, JSON.stringify({ messages: [{ role: "system", content: "x".repeat(30) }, { role: "user", content: "x".repeat(21) }] }))]) {
    assert.equal(response.status, 413);
    const body = (await response.json()) as Refused;
    assert.equal(body.error.code, "input_too_long");
    assert.equal(body.charged, false);
    assert.equal(body.maxInputChars, 50);
  }
  assert.equal(requests.length, 0);
  assert.equal(await store.get(budgetKey.toBase58()), undefined);
  const fits = await call(1, JSON.stringify({ input: "x".repeat(50) }));
  assert.equal(fits.status, 200, await fits.clone().text());
});

test("yes or no, a score and a schema are each held to their shape", async () => {
  const yesNo = setup({ file: { decision: { answers: "boolean" } }, replies: ["yes"] });
  assert.equal(((await (await yesNo.call(1, JSON.stringify({ input: "is this urgent?" }))).json()) as Served).reddi.decision.answer, true);
  const score = setup({ file: { decision: { answers: { min: 0, max: 1 } } }, replies: ["1.4", '{"answer":0.73}'] });
  const scored = (await (await score.call(1, JSON.stringify({ input: "how toxic?" }))).json()) as Served;
  assert.equal(scored.reddi.decision.answer, 0.73);
  assert.equal(scored.reddi.decision.attempts, 2, "1.4 is outside 0 to 1");
  const schema = { type: "object", additionalProperties: false, required: ["tool", "confidence"], properties: { tool: { enum: ["search", "calculator", "none"] }, confidence: { type: "number", minimum: 0, maximum: 1 } } };
  const router = setup({ file: { decision: { answers: { schema } } }, replies: ['{"tool":"search","confidence":0.9,"why":"x"}', '{"tool":"search","confidence":0.9}'] });
  const routed = await router.call(1, JSON.stringify({ input: "who won the 1992 world cup?" }));
  const routedBody = (await routed.json()) as Served;
  assert.deepEqual(routedBody.reddi.decision.answer, { tool: "search", confidence: 0.9 });
  assert.equal(routedBody.choices[0].message.content, '{"tool":"search","confidence":0.9}');
  assert.equal(routedBody.reddi.decision.attempts, 2, "an extra key is outside the schema");
});

test("the mock model gives a valid answer, so the flow can be tried without a model", async () => {
  const { call } = setup({ upstream: createMockUpstream() });
  const response = await call(1, JSON.stringify({ input: "anything" }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(((await response.json()) as Served).reddi.decision.answer, "spam");
});

test("a decision provider that turned constrained output off sends no response_format and is still checked", async () => {
  const { call, requests, replies } = setup({ file: { decision: { answers: ["spam", "not_spam"], constrained: false } } });
  replies.push("neither", "also neither");
  assert.equal((await call(1, JSON.stringify({ input: "x" }))).status, 502);
  assert.equal(requests[0].response_format, undefined);
});

test("config: a decision provider needs a price per decision and Budgets, and nothing else about price", () => {
  const errors = (overrides: Record<string, unknown>) => {
    const parsed = parseProviderConfig(configFile({ ...spamCheck, ...overrides } as never), {});
    return parsed.ok ? [] : parsed.errors;
  };
  assert.deepEqual(errors({}), []);
  assert.ok(errors({ budgets: { enabled: false } }).some((e) => e.startsWith("budgets.enabled: a decision provider takes no lock and is paid from Budgets first")));
  assert.ok(errors({ budgets: undefined }).some((e) => e.startsWith("budgets.enabled:")));
  assert.ok(errors({ price: { currency: "USDC" } }).some((e) => e.startsWith("price.perDecision:")));
  assert.ok(errors({ price: { currency: "USDC", perDecision: "0" } }).some((e) => e.startsWith("price.perDecision:")));
  assert.ok(errors({ price: { currency: "USDC", perDecision: "0.0000001" } }).some((e) => e.startsWith("price.perDecision:")), "USDC has 6 decimal places");
  assert.ok(errors({ price: { currency: "USDC", perDecision: "0.0002", outputPerMillion: "1" } }).some((e) => e.startsWith("price.outputPerMillion:")));
  assert.ok(errors({ sessions: { enabled: true } }).some((e) => e.startsWith("sessions.enabled: a decision provider")));
  assert.ok(errors({ decision: { answers: ["only_one"] } }).some((e) => e.startsWith("decision.answers:")));
  assert.ok(errors({ decision: { answers: ["Spam", "spam"] } }).some((e) => e.includes("labels must differ")));
  assert.ok(errors({ decision: { answers: { min: 1, max: 1 } } }).some((e) => e.includes("min below max")));
  assert.ok(errors({ decision: { answers: { schema: { type: "object", patternProperties: {} } } } }).some((e) => e.includes("patternProperties: not supported")));
  assert.ok(errors({ decision: { answers: { schema: { type: "string" } } } }).some((e) => e.includes("schema.type: must be object")));
  assert.ok(errors({ decision: { answers: ["a", "b"], maxInputChars: 0 } }).some((e) => e.startsWith("decision.maxInputChars:")));
  assert.ok(errors({ decision: { answers: ["a", "b"], retries: 5 } }).some((e) => e === "decision.retries: not a setting"));
  // A price per decision without the decision block is refused, and other providers are untouched.
  const plain = parseProviderConfig(configFile({ price: { currency: "USDC", inputPerMillion: "3", outputPerMillion: "15", perDecision: "0.1" } } as never), {});
  assert.ok(!plain.ok && plain.errors.some((e) => e.startsWith("price.perDecision: needs a decision block")));
  assert.equal(config().decision, undefined);
  assert.equal(priceSummary(config(spamCheck as never)), "0.0002 USDC a decision, from Budgets only");
  assert.equal(priceSummary(config()), "3 in / 15 out USDC per million tokens");
  // The smallest price is one base unit a decision; SOL decisions work the same.
  assert.equal(config({ ...spamCheck, price: { currency: "USDC", perDecision: "0.000001" } } as never).terms.price.outputPerMillion, "0.001");
  assert.equal(config({ ...spamCheck, price: { currency: "SOL", perDecision: "0.00001" }, budgets: { enabled: true, minReservation: "0.001" } } as never).terms.price.outputPerMillion, "0.01");
});

test("a price per decision becomes the per-million price that charges exactly it", () => {
  assert.equal(perDecisionToOutputPerMillion("0.0002"), "0.2");
  assert.equal(perDecisionToOutputPerMillion("0.000001"), "0.001");
  assert.equal(perDecisionToOutputPerMillion("1"), "1000");
  assert.equal(perDecisionToOutputPerMillion("0.01"), "10");
  assert.equal(perDecisionToOutputPerMillion("12.3456"), "12345.6");
  assert.equal(perDecisionToOutputPerMillion("-1"), undefined);
  assert.equal(perDecisionToOutputPerMillion("abc"), undefined);
});

test("reading an answer: only the declared shape counts", () => {
  const of = (answers: unknown): DecisionConfig => {
    const errors: string[] = [];
    const parsed = parseDecisionConfig({ answers }, errors);
    assert.deepEqual(errors, []);
    return parsed!;
  };
  const labels = of(["billing", "tech support", "other"]);
  const read = (d: DecisionConfig, content: string) => { const r = readDecision(d, content); return r.ok ? r.answer : undefined; };
  assert.equal(read(labels, "Tech Support"), "tech support");
  assert.equal(read(labels, '{"answer":"billing"}'), "billing");
  assert.equal(read(labels, '{"answer":"billing","reason":"invoice"}'), undefined);
  assert.equal(read(labels, "billing or other"), undefined);
  assert.equal(read(labels, "I think billing"), undefined);
  assert.equal(read(labels, ""), undefined);
  assert.equal(read(labels, "<think>billing</think>"), undefined);
  assert.equal(read(of(["1", "2", "3"]), "2"), "2");
  assert.equal(read(of(["1", "2", "3"]), "4"), undefined);
  const yesNo = of("boolean");
  assert.equal(read(yesNo, "No."), false);
  assert.equal(read(yesNo, '{"answer":true}'), true);
  assert.equal(read(yesNo, "1"), undefined);
  const score = of({ min: -1, max: 1 });
  assert.equal(read(score, "-0.5"), -0.5);
  assert.equal(read(score, '{"answer":"0.25"}'), 0.25);
  assert.equal(read(score, "2"), undefined);
  assert.equal(read(score, "NaN"), undefined);
  assert.equal(meetsDecisionSchema({ type: "array", items: { type: "integer" }, maxItems: 2 }, [1, 2]), true);
  assert.equal(meetsDecisionSchema({ type: "array", items: { type: "integer" }, maxItems: 2 }, [1, 2.5]), false);
  assert.deepEqual(decisionSchemaProblems({ type: "object", properties: { a: { $ref: "#/x" } } }).length, 1);
});

// ---- System One decision models (#1464): a typed question, answered with probabilities ----

const ROUTER_LABELS = ["writing", "code", "research", "image", "voice", "video"];
const router = {
  upstream: { provider: "systemone", baseUrl: "http://127.0.0.1:11434/v1", model: "router-model" },
  decision: { answers: ROUTER_LABELS, question: "Which specialist should take this request?", descriptions: { code: "Writing or fixing software" } },
};
const yesNo = (threshold?: number) => ({
  upstream: { provider: "systemone", baseUrl: "http://127.0.0.1:11434/v1", model: "safety-model" },
  decision: { answers: "boolean", question: "Is this safe to act on?", ...(threshold === undefined ? {} : { threshold }) },
});
/** A System One model that gives the queued answers, and records what it was asked. */
function systemOneModel(answers: unknown[]) {
  const asked: DecideRequest[] = [];
  const upstream: Upstream = {
    async createChatCompletion() { throw new Error("a System One provider never chats"); },
    async decide(request) { asked.push(request); const next = answers.shift(); if (next instanceof Error) throw next; return { model: "served-model", answer: next }; },
  };
  return { upstream, asked };
}
const spread = (winner: string, p: number) => Object.fromEntries(ROUTER_LABELS.map((label) => [label, label === winner ? p : (1 - p) / 5]));
type Decided = { choices: { message: { content: string } }[]; model: string; reddi: { decision: Record<string, unknown>; metered: { outputTokens: number; budget: { cost: string } } } };

test("RAP-TUT-S1MODEL-S1: a choice over six labels gives one declared label with a probability for each, one decision charged, a receipt that verifies", async () => {
  const model = systemOneModel([{ type: "choice", choice: "code", probabilities: spread("code", 0.9), confidence: 0.9 }]);
  const { call, store } = setup({ file: router, upstream: model.upstream });
  const response = await call(1, JSON.stringify({ input: "fix the failing unit test in my repo" }));
  assert.equal(response.status, 200, await response.clone().text());
  const text = await response.clone().text();
  const served = JSON.parse(text) as Decided;
  const content = JSON.parse(served.choices[0].message.content) as { answer: string; confidence: number; probabilities: Record<string, number> };
  assert.equal(content.answer, "code");
  assert.equal(content.confidence, 0.9);
  assert.deepEqual(Object.keys(content.probabilities), ROUTER_LABELS);
  assert.equal(served.reddi.decision.answer, "code");
  assert.deepEqual(served.reddi.decision.probabilities, content.probabilities);
  assert.equal(served.reddi.decision.confidence, 0.9);
  assert.deepEqual([served.reddi.decision.decisions, served.reddi.decision.attempts], [1, 1]);
  assert.deepEqual([served.reddi.metered.outputTokens, served.reddi.metered.budget.cost], [1000, "0.0002"]);
  assert.equal((await store.get(budgetKey.toBase58()))?.spent, PRICE.toString());
  const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as SignedReddiReceiptV2;
  assert.equal(verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58(), budget: { address: budgetKey.toBase58() } }).ok, true);
  assert.equal((signed.receipt as unknown as { responseHash: string }).responseHash, createHash("sha256").update(text).digest("hex"));
  // The model was asked once: the buyer's input as the state, the provider's question, each label with what it means.
  assert.equal(model.asked.length, 1);
  assert.equal(model.asked[0].model, "router-model");
  assert.equal(model.asked[0].state, "fix the failing unit test in my repo");
  assert.deepEqual(model.asked[0].question, { type: "choice", instructions: "Which specialist should take this request?", criteria: { writing: "writing", code: "Writing or fixing software", research: "research", image: "image", voice: "voice", video: "video" } });
  // The paid answer meets the schema the ADL states.
  assert.equal(meetsDecisionSchema(setup({ file: router, upstream: model.upstream }).cfg.decision!.answerSchema, content), true);
});

test("RAP-TUT-S1MODEL-S2: a yes or no follows the provider's threshold, and the raw probability is returned", async () => {
  const strict = systemOneModel([{ type: "noul", noul: 0.65 }, { type: "noul", noul: 0.8 }]);
  const { call } = setup({ file: yesNo(0.8), upstream: strict.upstream });
  const below = (await (await call(1, JSON.stringify({ input: "send the weekly report" }))).json()) as Decided;
  assert.equal(below.choices[0].message.content, '{"answer":false,"probability":0.65}');
  assert.deepEqual([below.reddi.decision.answer, below.reddi.decision.probability, below.reddi.decision.threshold], [false, 0.65, 0.8]);
  const at = (await (await call(2, JSON.stringify({ input: "send the weekly report" }))).json()) as Decided;
  assert.deepEqual([at.reddi.decision.answer, at.reddi.decision.probability], [true, 0.8]);
  assert.deepEqual(strict.asked[0].question, { type: "noul", instructions: "Is this safe to act on?", criteria: { false: "No", true: "Yes" } });
  // Without a threshold the answer is true from 0.5.
  const plain = systemOneModel([{ type: "noul", noul: 0.65 }]);
  const served = (await (await setup({ file: yesNo(), upstream: plain.upstream }).call(1, JSON.stringify({ input: "x" }))).json()) as Decided;
  assert.deepEqual([served.reddi.decision.answer, served.reddi.decision.threshold], [true, 0.5]);
});

test("RAP-TUT-S1MODEL-S3: a model that is down, or answers out of shape, fails with a clear code and charges nothing", async () => {
  const malformed: unknown[] = [
    undefined,
    "code",
    { type: "choice", choice: "poetry", probabilities: spread("code", 0.9) },
    { type: "choice", choice: "code" },
    { type: "choice", choice: "code", probabilities: { ...spread("code", 0.9), video: 1.2 } },
    { type: "choice", choice: "code", probabilities: { code: 0.9 } },
    { type: "choice", choice: "code", probabilities: spread("code", 0.9), confidence: "high" },
    { type: "noul", noul: 0.4 },
  ];
  const model = systemOneModel([...malformed, new UpstreamError("the model could not be reached")]);
  const { call, store } = setup({ file: router, upstream: model.upstream });
  for (let n = 0; n < malformed.length; n++) {
    const response = await call(1, JSON.stringify({ input: "hello" }));
    const body = (await response.json()) as Refused;
    assert.deepEqual([response.status, body.error.code, body.charged], [502, "decision_invalid", false], JSON.stringify(malformed[n]));
    assert.doesNotMatch(body.error.message, /twice/);
  }
  // Asked once each: a System One model gives the same answer to the same input.
  assert.equal(model.asked.length, malformed.length);
  const down = await call(1, JSON.stringify({ input: "hello" }));
  const body = (await down.json()) as Refused;
  assert.deepEqual([down.status, body.error.code, body.charged], [502, "model_unavailable", false]);
  assert.equal((await store.get(budgetKey.toBase58()))?.spent ?? "0", "0");
  // A yes or no out of range is refused the same way.
  const odd = systemOneModel([{ type: "noul", noul: 1.5 }, { type: "noul" }, { type: "choice", choice: "true", probabilities: {} }]);
  const safety = setup({ file: yesNo(), upstream: odd.upstream });
  for (let n = 0; n < 3; n++) assert.equal(((await (await safety.call(1, JSON.stringify({ input: "x" }))).json()) as Refused).error.code, "decision_invalid");
});

test("RAP-TUT-S1MODEL-S4: the ADL and the public metadata state the question, the labels, the price of a decision and that probabilities are returned", async () => {
  const { cfg } = setup({ file: router, upstream: systemOneModel([]).upstream });
  const document = providerAdl(cfg);
  assert.equal(checkAdlConformance(document, { requestedLevel: 3 }).status, "pass");
  const parsed = parseAdlDocument(formatAdlDocument(document));
  assert.ok(parsed.ok);
  const read = providerTermsFromAdl(parsed.document);
  assert.ok(read.ok);
  assert.equal(adlPricePerUnit(read.terms.price), "0.0002");
  const schema = read.terms.decision!.answerSchema as { required: string[]; properties: { answer: { enum: string[]; description: string }; probabilities: { required: string[]; properties: Record<string, { description: string }> } } };
  assert.deepEqual(schema.required, ["answer", "confidence", "probabilities"]);
  assert.deepEqual(schema.properties.answer.enum, ROUTER_LABELS);
  assert.match(schema.properties.answer.description, /Which specialist should take this request\?/);
  assert.deepEqual(schema.properties.probabilities.required, ROUTER_LABELS);
  assert.equal(schema.properties.probabilities.properties.code.description, "Writing or fixing software");
  const metadata = providerMetadata(cfg) as { decision: { systemOne: Record<string, unknown>; answers: unknown } };
  assert.deepEqual(metadata.decision.answers, { type: "labels", labels: ROUTER_LABELS });
  assert.equal(metadata.decision.systemOne.question, "Which specialist should take this request?");
  assert.match(String(metadata.decision.systemOne.returns), /probability for each label/);
  // A yes or no states its threshold rule in the ADL's schema and in the metadata.
  const safety = setup({ file: yesNo(0.8), upstream: systemOneModel([]).upstream }).cfg;
  const answer = (safety.decision!.answerSchema as { properties: { answer: { description: string } } }).properties.answer;
  assert.match(answer.description, /true when probability is at or above 0\.8/);
  assert.equal(checkAdlConformance(providerAdl(safety), { requestedLevel: 3 }).status, "pass");
  assert.equal(((providerMetadata(safety) as { decision: { systemOne: { threshold: number } } }).decision.systemOne).threshold, 0.8);
});

test("a System One provider's settings: what is refused, and why", () => {
  const errorsOf = (overrides: Record<string, unknown>) => { const parsed = parseProviderConfig(configFile({ ...spamCheck, ...overrides } as never), {}); return parsed.ok ? [] : parsed.errors; };
  const so = router.upstream;
  assert.deepEqual(errorsOf(router), []);
  assert.deepEqual(errorsOf(yesNo(1)), []);
  const parsed = parseProviderConfig(configFile({ ...spamCheck, ...router } as never), {});
  assert.ok(parsed.ok);
  assert.equal(parsed.config.upstream.provider, "systemone");
  assert.equal(typeof upstreamFor(parsed.config).decide, "function", "the server asks the System One route, not the chat route");
  assert.match(errorsOf({ upstream: so, decision: undefined }).join("\n"), /decision: a System One model/);
  assert.match(errorsOf({ ...router, systemPrompt: "Be brief." }).join("\n"), /systemPrompt: a System One model takes no system prompt/);
  assert.match(errorsOf({ upstream: so, decision: { answers: ROUTER_LABELS } }).join("\n"), /decision\.question: say what the model is asked/);
  assert.match(errorsOf({ upstream: so, decision: { ...router.decision, answers: { min: 0, max: 1 } } }).join("\n"), /a System One model answers with one of a list of labels, or "boolean"/);
  assert.match(errorsOf({ upstream: so, decision: { ...router.decision, answers: { schema: { type: "object" } } } }).join("\n"), /a System One model answers with/);
  assert.match(errorsOf({ upstream: so, decision: { ...router.decision, constrained: false } }).join("\n"), /decision\.constrained: not for a System One model/);
  assert.match(errorsOf({ upstream: so, decision: { ...router.decision, maxModelTokens: 8 } }).join("\n"), /decision\.maxModelTokens: not for a System One model/);
  assert.match(errorsOf({ upstream: so, decision: { ...router.decision, threshold: 0.7 } }).join("\n"), /decision\.threshold: only for "boolean" answers/);
  assert.match(errorsOf({ upstream: so, decision: { ...router.decision, descriptions: { poetry: "verse" } } }).join("\n"), /decision\.descriptions\.poetry: not one of this provider's answers/);
  assert.match(errorsOf({ upstream: so, decision: { ...router.decision, answers: Array.from({ length: 27 }, (_, i) => `label${i}`), descriptions: {} } }).join("\n"), /at most 26 labels/);
  for (const threshold of [0, 1.01, -1, "0.5"]) assert.match(errorsOf(yesNo(threshold as number)).join("\n"), /decision\.threshold: the probability from which/);
  assert.match(errorsOf({ ...router, upstream: { ...so, warmUp: { onStart: true } } }).join("\n"), /upstream\.warmUp: only for a chat model/);
  assert.match(errorsOf({ ...router, upstream: { provider: "systemone", model: "m" } }).join("\n"), /upstream\.baseUrl: must be the base URL of a server with a \/systemone route/);
  // A chat model's decisions take no question: its instructions are the system prompt.
  assert.match(errorsOf({ decision: { answers: ["spam", "not_spam"], question: "Is it spam?" } }).join("\n"), /decision\.question: only for a System One model/);
  // A handler built for a System One provider needs an upstream that can decide.
  assert.throws(() => setup({ file: router, upstream: { async createChatCompletion() { return {}; } } }), /needs an upstream that can decide/);
});

test("the System One upstream posts one question to /systemone and hands back that answer; the mock answers in shape", async () => {
  const sent: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const replies: { ok: boolean; status: number; body: unknown }[] = [
    { ok: true, status: 200, body: { model: "clef-flash:9b", answers: { decision: { type: "noul", noul: 0.959 } }, usage: { input_tokens: 40, output_tokens: 1 } } },
    { ok: false, status: 404, body: {} },
    { ok: true, status: 200, body: { answers: {} } },
  ];
  const upstream = createSystemOneUpstream({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k", fetchImpl: async (url, init) => { sent.push({ url, body: JSON.parse(init.body) as Record<string, unknown>, headers: init.headers }); const r = replies.shift()!; return { ok: r.ok, status: r.status, json: async () => r.body }; } });
  const question = { type: "noul" as const, instructions: "Is this safe to act on?", criteria: { false: "No", true: "Yes" } };
  assert.deepEqual(await upstream.decide!({ model: "clef-flash", state: "delete the backups", question }), { model: "clef-flash:9b", answer: { type: "noul", noul: 0.959 } });
  assert.equal(sent[0].url, "http://127.0.0.1:11434/v1/systemone");
  assert.equal(sent[0].headers.authorization, "Bearer k");
  assert.deepEqual(sent[0].body, { model: "clef-flash", state: "delete the backups", questions: { decision: question } });
  await assert.rejects(upstream.decide!({ model: "clef-flash", state: "x", question }), (error: unknown) => error instanceof UpstreamError && error.status === 404);
  assert.deepEqual(await upstream.decide!({ model: "clef-flash", state: "x", question }), { answer: undefined });
  await assert.rejects(upstream.createChatCompletion({ model: "m", messages: [], max_tokens: 1 }), /decisions only/);
  const down = createSystemOneUpstream({ baseUrl: "http://127.0.0.1:1/v1", fetchImpl: async () => { throw new Error("connect ECONNREFUSED with a secret"); } });
  await assert.rejects(down.decide!({ model: "m", state: "x", question }), (error: unknown) => error instanceof UpstreamError && !/secret/.test(error.message));
  // upstream.mock: the first label for certain, or a probability of 0, so the whole flow can be tried without a model.
  const mocked = setup({ file: { ...router, upstream: { ...router.upstream, mock: true } }, upstream: createMockUpstream() });
  const served = (await (await mocked.call(1, JSON.stringify({ input: "anything" }))).json()) as Decided;
  assert.deepEqual([served.reddi.decision.answer, served.reddi.decision.confidence], ["writing", 1]);
  const mockedYesNo = setup({ file: { ...yesNo(), upstream: { ...router.upstream, mock: true } }, upstream: createMockUpstream() });
  assert.equal(((await (await mockedYesNo.call(1, JSON.stringify({ input: "anything" }))).json()) as Decided).reddi.decision.answer, false);
});
