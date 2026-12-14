import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { SOLANA_GENESIS_HASHES } from "@redditech/x402-solana";
import { runCli } from "../src/cli.js";
import { parseProviderConfig } from "../src/config.js";
import { formatDoctor, runDoctor } from "../src/doctor.js";
import { agentAddress } from "../src/registry.js";
import { startProvider } from "../src/server.js";
import { ESCROW_PROTOCOL_TREASURY } from "@redditech/x402-solana";
import { Keypair } from "@solana/web3.js";
import { ata, config, configFile, fakeChain, provider, tokenAccount } from "./helpers.js";

const key = { ok: true as const, key: { keypair: provider, signMessage: () => new Uint8Array(64) } };
const okFetch = async () => ({ ok: true, status: 200 });
/** The public address answers as this provider. */
const ownAddress = { getJson: async () => ({ status: 200, body: { protocol: "reddi-agent-protocol", walletAddress: provider.publicKey.toBase58(), network: "solana-devnet" } }) };
const statusOf = (result: Awaited<ReturnType<typeof runDoctor>>, name: string) => result.checks.find((c) => c.name === name)?.status;

test("a correct setup passes every check that can fail", async () => {
  const result = await runDoctor({ config: config({ upstream: { baseUrl: "https://model.example/v1" }, publicUrl: "https://provider.example" }), chain: fakeChain(null), key, fetchImpl: okFetch, reach: ownAddress, canWrite: () => true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.map((c) => c.status), Array(result.checks.length).fill("pass"), formatDoctor(result));
  assert.match(formatDoctor(result), /Ready\.$/);
});

test("a missing token account fails with the command that creates it", async () => {
  const chain = fakeChain(null);
  chain.accounts.delete(ata(provider.publicKey).toBase58());
  const result = await runDoctor({ config: config(), chain, key, fetchImpl: okFetch, canWrite: () => true });
  assert.equal(result.ok, false);
  const check = result.checks.find((c) => c.name === "USDC token account")!;
  assert.equal(check.status, "fail");
  assert.equal(check.fix, "Create it: rap-provider token-account");
});

test("with budgets on, a wallet that is not a registered agent is warned: no budget could reserve a slice for it", async () => {
  const chain = fakeChain(null);
  const off = await runDoctor({ config: config(), chain, key, fetchImpl: okFetch, canWrite: () => true });
  assert.equal(off.checks.find((c) => c.name === "Pooled budgets"), undefined);
  const on = await runDoctor({ config: config({ budgets: { enabled: true } } as never), chain, key, fetchImpl: okFetch, canWrite: () => true });
  assert.deepEqual([statusOf(on, "Pooled budgets"), on.ok], ["warn", true]);
  assert.match(on.checks.find((c) => c.name === "Pooled budgets")!.fix!, /rap-provider register/);
  const record = Buffer.alloc(8 + 32 + 1 + 4 + 5);
  provider.publicKey.toBuffer().copy(record, 8);
  record.writeUInt32LE(5, 41);
  record.write("model", 45);
  chain.accounts.set(agentAddress(config().terms.programId, provider.publicKey).toBase58(), { owner: config().terms.programId, data: record, lamports: 1_000_000n, executable: false });
  const registered = await runDoctor({ config: config({ budgets: { enabled: true } } as never), chain, key, fetchImpl: okFetch, canWrite: () => true });
  assert.equal(statusOf(registered, "Pooled budgets"), "pass");
});

test("a frozen or missing treasury account fails, a frozen payout account fails unless a recovery account is ready, and a pause is shown", async () => {
  const run = (chain = fakeChain(null), file = {}) => runDoctor({ config: config(file), chain, key, fetchImpl: okFetch, canWrite: () => true });

  const frozenTreasury = fakeChain(null);
  frozenTreasury.accounts.set(ata(ESCROW_PROTOCOL_TREASURY).toBase58(), tokenAccount(ESCROW_PROTOCOL_TREASURY, 2));
  const treasury = await run(frozenTreasury);
  assert.equal(statusOf(treasury, "Protocol treasury"), "fail");
  assert.match(treasury.checks.find((c) => c.name === "Protocol treasury")!.detail, /frozen/);
  const missingTreasury = fakeChain(null);
  missingTreasury.accounts.delete(ata(ESCROW_PROTOCOL_TREASURY).toBase58());
  assert.equal(statusOf(await run(missingTreasury), "Protocol treasury"), "fail");

  const frozenPayout = fakeChain(null);
  frozenPayout.accounts.set(ata(provider.publicKey).toBase58(), tokenAccount(provider.publicKey, 2));
  assert.equal(statusOf(await run(frozenPayout), "USDC token account"), "fail");
  const recovery = Keypair.generate().publicKey;
  frozenPayout.accounts.set(recovery.toBase58(), tokenAccount(provider.publicKey));
  const recovered = await run(frozenPayout, { payoutAccount: recovery.toBase58() });
  assert.deepEqual([statusOf(recovered, "USDC token account"), statusOf(recovered, "Recovery payout account"), recovered.ok], ["warn", "pass", true]);
  // A recovery account someone else owns is a failure.
  frozenPayout.accounts.set(recovery.toBase58(), tokenAccount(Keypair.generate().publicKey));
  assert.equal(statusOf(await run(frozenPayout, { payoutAccount: recovery.toBase58() }), "Recovery payout account"), "fail");

  const paused = await run(fakeChain(null), { pausedCurrencies: ["USDC"] });
  assert.deepEqual([statusOf(paused, "Payments"), paused.ok], ["warn", true]);
});

test("standard payments: nothing is added while they are off, and each thing they need has its own line when they are on", async () => {
  const run = (file: Record<string, unknown>, extra: Partial<Parameters<typeof runDoctor>[0]> = {}, chain = fakeChain(null)) =>
    runDoctor({ config: config(file as never), chain, key, fetchImpl: okFetch, canWrite: () => true, mppPackages: () => ({ ok: true }), ...extra });
  const names = ["Standard payments", "Standard payment account", "Standard payment fees", "Standard payment record", "MPP packages"];

  const off = await run({});
  assert.deepEqual(off.checks.filter((c) => names.includes(c.name)), []);

  const exact = await run({ payments: { exact: { enabled: true } } });
  assert.deepEqual(names.map((n) => statusOf(exact, n)), ["pass", undefined, "pass", "pass", undefined], formatDoctor(exact));
  assert.match(exact.checks.find((c) => c.name === "Standard payments")!.detail, /x402 exact: .*no refund of unused tokens, no judge and no rating/);

  const both = await run({ payments: { exact: { enabled: true }, mppCharge: { enabled: true } } });
  assert.deepEqual(names.map((n) => statusOf(both, n)), ["pass", undefined, "pass", "pass", "pass"]);
  assert.match(both.checks.find((c) => c.name === "Standard payments")!.detail, /x402 exact and MPP charge/);

  // The optional packages are missing or at another version: the provider would not start.
  const missing = await run({ payments: { mppCharge: { enabled: true } } }, { mppPackages: () => ({ ok: false, message: "MPP charge needs @solana/pay-kit 0.15.1 installed beside the kit (found 0.14.0): npm install x" }) });
  const packages = missing.checks.find((c) => c.name === "MPP packages")!;
  assert.deepEqual([packages.status, missing.ok], ["fail", false]);
  assert.match(packages.detail, /found 0\.14\.0\)$/);
  assert.match(packages.fix!, /npm install @solana\/pay-kit@0\.15\.1 mppx@0\.22\.14/);

  // The record file cannot be written: a paid call that was not served could not be refunded after a restart.
  const noDisk = await run({ payments: { exact: { enabled: true, file: "/nowhere/exact.jsonl" } } }, { canWrite: (directory) => directory !== dirname(resolve("/nowhere/exact.jsonl")) });
  assert.deepEqual([statusOf(noDisk, "Standard payment record"), statusOf(noDisk, "Payment memory"), noDisk.ok], ["fail", "pass", false]);

  // A frozen token account with a recovery account ready is a warning for escrow payouts, and a failure for standard payments.
  const frozen = fakeChain(null);
  frozen.accounts.set(ata(provider.publicKey).toBase58(), tokenAccount(provider.publicKey, 2));
  const recovery = Keypair.generate().publicKey;
  frozen.accounts.set(recovery.toBase58(), tokenAccount(provider.publicKey));
  const frozenRun = await run({ payoutAccount: recovery.toBase58(), payments: { exact: { enabled: true } } }, {}, frozen);
  assert.deepEqual([statusOf(frozenRun, "USDC token account"), statusOf(frozenRun, "Standard payment account"), frozenRun.ok], ["warn", "fail", false], formatDoctor(frozenRun));

  // Enough SOL to pass the wallet line, but not many sponsored payments.
  const low = fakeChain(null);
  low.accounts.set(provider.publicKey.toBase58(), { ...low.accounts.get(provider.publicKey.toBase58())!, lamports: 15_000_000n });
  const lowRun = await run({ payments: { exact: { enabled: true } } }, {}, low);
  const fees = lowRun.checks.find((c) => c.name === "Standard payment fees")!;
  assert.deepEqual([statusOf(lowRun, "Wallet balance"), fees.status, lowRun.ok], ["pass", "warn", true]);
  assert.match(fees.detail, /only about 1500 of them/);
});

test("the wrong cluster stops the run at the RPC line", async () => {
  const chain = fakeChain(null);
  chain.genesis = SOLANA_GENESIS_HASHES["solana-mainnet-beta"];
  const result = await runDoctor({ config: config(), chain, key, fetchImpl: okFetch, canWrite: () => true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.map((c) => c.name), ["Configuration", "ADL", "RPC endpoint"]);
});

test("an unfunded wallet, a missing program, a bad key, a dead model and an unwritable disk each fail on their own line", async () => {
  const chain = fakeChain(null);
  chain.accounts.get(provider.publicKey.toBase58())!.lamports = 1_000n;
  chain.accounts.delete("DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu");
  const result = await runDoctor({
    config: config({ upstream: { baseUrl: "https://model.example/v1" } }),
    chain,
    key: { ok: false, message: "the key file could not be read" },
    fetchImpl: async () => ({ ok: false, status: 401 }),
    canWrite: () => false,
  });
  for (const name of ["Escrow program", "Wallet balance", "Signing key", "Model", "Payment memory"]) assert.equal(statusOf(result, name), "fail", name);
  assert.match(result.checks.find((c) => c.name === "Model")!.fix!, /UPSTREAM_API_KEY/);
});

test("the signing key line names the file it read, and flags the Solana CLI default", async () => {
  const own = await runDoctor({ config: config({ keypairPath: "~/keys/provider.json" }), chain: fakeChain(null), key, fetchImpl: okFetch, canWrite: () => true });
  const ownLine = own.checks.find((c) => c.name === "Signing key")!;
  assert.equal(ownLine.status, "pass");
  assert.match(ownLine.detail, /read ~\/keys\/provider\.json to compare its public key; nothing from it is printed or sent\)$/);
  const cliDefault = await runDoctor({ config: config({ keypairPath: "~/.config/solana/id.json" }), chain: fakeChain(null), key: { ok: false, message: "the key file does not belong to the wallet in the config" }, fetchImpl: okFetch, canWrite: () => true });
  const defaultLine = cliDefault.checks.find((c) => c.name === "Signing key")!;
  assert.equal(defaultLine.status, "fail");
  assert.match(defaultLine.detail, /^the key file does not belong to the wallet in the config \(read ~\/\.config\/solana\/id\.json .*Solana CLI's default key/);
});

test("mock answers and a localhost address are warnings on devnet", async () => {
  const devnet = await runDoctor({ config: config(), chain: fakeChain(null), key, fetchImpl: okFetch, canWrite: () => true });
  assert.equal(devnet.ok, true);
  assert.equal(statusOf(devnet, "Model"), "warn");
  assert.equal(statusOf(devnet, "Public address"), "warn");
  assert.match(formatDoctor(devnet), /Ready, with 2 to look at\./);
});

test("doctor output never holds key material", async () => {
  const result = await runDoctor({ config: config({ upstream: { baseUrl: "https://model.example/v1", apiKeyEnv: "K" } }, { K: "sk-secret-value" }), chain: fakeChain(null), key, fetchImpl: okFetch, canWrite: () => true });
  const text = formatDoctor(result) + JSON.stringify(result);
  assert.ok(!text.includes("sk-secret-value"));
  assert.ok(!text.includes(String([...provider.secretKey.subarray(0, 4)])));
});

function io(env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t), env } };
}

test("init writes a config that parses, and will not overwrite one", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "rap-cli-")), "provider.json");
  const a = io();
  assert.equal(await runCli(["init", "--config", path, "--wallet", provider.publicKey.toBase58()], a.io), 0);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).wallet, provider.publicKey.toBase58());
  assert.match(a.out[0], /Solana CLI default, ~\/\.config\/solana\/id\.json/);
  const b = io();
  assert.equal(await runCli(["init", "--config", path], b.io), 1);
  assert.match(b.err[0], /already exists/);
  const c = io();
  assert.equal(await runCli(["init", "--config", `${path}.2`, "--wallet", "nope"], c.io), 1);
});

test("help prints, an unknown command and a bad config exit non-zero", async () => {
  const a = io();
  assert.equal(await runCli(["--help"], a.io), 0);
  assert.match(a.out[0], /init/);
  assert.equal(await runCli(["frobnicate"], io().io), 1);
  const path = join(mkdtempSync(join(tmpdir(), "rap-cli-")), "provider.json");
  writeFileSync(path, JSON.stringify({ ...configFile(), wallet: "nope" }));
  const b = io();
  assert.equal(await runCli(["start", "--config", path], b.io), 1);
  assert.match(b.err[0], /wallet:/);
  assert.equal(await runCli(["doctor", "--config", join(path, "missing")], io().io), 1);
  writeFileSync(path, JSON.stringify({ ...configFile(), systemPromptFile: "no-such-prompt.txt" }));
  const c = io();
  assert.equal(await runCli(["start", "--config", path], c.io), 1);
  assert.match(c.err[0], /systemPromptFile/);
});

test("start refuses without the wallet's key, and refuses to sell mock answers on mainnet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-cli-"));
  const path = join(dir, "provider.json");
  writeFileSync(path, JSON.stringify(configFile({ replayFile: join(dir, "accepted.log") })));
  const a = io();
  assert.equal(await runCli(["start", "--config", path], a.io), 1);
  assert.match(a.err[0], /cannot start: no key file is configured/);

  const keyPath = join(dir, "id.json");
  writeFileSync(keyPath, JSON.stringify([...provider.secretKey]));
  chmodSync(keyPath, 0o600);
  const mainnet = config({ network: "solana-mainnet-beta", publicUrl: "https://provider.example", keypairPath: keyPath, replayFile: join(dir, "accepted.log") }, { SOLANA_RPC_URL: "https://rpc.example" });
  const refused = await startProvider(mainnet);
  assert.deepEqual(refused, { ok: false, message: "mock answers cannot be sold on mainnet: set upstream.mock to false" });
});

test("start serves a paid call over HTTP end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-cli-"));
  const keyPath = join(dir, "id.json");
  writeFileSync(keyPath, JSON.stringify([...provider.secretKey]));
  chmodSync(keyPath, 0o600);
  const chain = fakeChain();
  const started = await startProvider(config({ keypairPath: keyPath, replayFile: join(dir, "accepted.log"), sessions: { file: join(dir, "sessions.jsonl") }, port: 0 as unknown as number }, { PORT: "18787" }), { chain, host: "127.0.0.1" });
  assert.ok(started.ok);
  try {
    const { paymentHeader, singleCallHeaders } = await import("./helpers.js");
    const body = JSON.stringify({ messages: [{ role: "user", content: "hello there" }], max_tokens: 50 });
    const unpaid = await fetch("http://127.0.0.1:18787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(unpaid.status, 402);
    const paid = await fetch("http://127.0.0.1:18787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", "x402-payment": paymentHeader(), ...(await singleCallHeaders(body, Date.now())) }, body });
    assert.equal(paid.status, 200);
    assert.ok(paid.headers.get("x-reddi-provider-receipt"));
    assert.equal(chain.sent.length, 1);
  } finally {
    await started.close();
  }
});

test("init --media writes a speech, image or video provider's config that parses", async () => {
  for (const kind of ["speech", "image", "video"] as const) {
    const path = join(mkdtempSync(join(tmpdir(), "rap-cli-")), "provider.json");
    const a = io();
    assert.equal(await runCli(["init", "--media", kind, "--config", path, "--wallet", provider.publicKey.toBase58()], a.io), 0, a.err.join("\n"));
    const parsed = parseProviderConfig(JSON.parse(readFileSync(path, "utf8")), {});
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
    assert.equal(parsed.ok && parsed.config.media?.kind, kind);
    assert.equal(parsed.ok && parsed.config.budgets.enabled, true);
    assert.equal(parsed.ok && parsed.config.outputUnit?.unit, kind === "image" ? "image" : "second");
  }
  const bad = io();
  assert.equal(await runCli(["init", "--media", "music", "--config", join(mkdtempSync(join(tmpdir(), "rap-cli-")), "provider.json")], bad.io), 1);
  assert.match(bad.err[0], /--media must be speech, image or video/);
});

test("standard upto: nothing is added while it is off, and its account, rent and record each have a line when it is on", async () => {
  const run = (file: Record<string, unknown>, extra: Partial<Parameters<typeof runDoctor>[0]> = {}, chain = fakeChain(null)) =>
    runDoctor({ config: config(file as never), chain, key, fetchImpl: okFetch, canWrite: () => true, ...extra });
  const names = ["Standard upto payments", "Standard upto account", "Standard upto rent", "Standard upto record"];

  const off = await run({});
  assert.deepEqual(off.checks.filter((c) => names.includes(c.name)), []);

  // The test wallet holds 0.05 SOL: enough rent for 28 channels at once.
  const on = await run({ payments: { upto: { enabled: true, maxOpenChannels: 20 } } });
  assert.deepEqual(names.map((n) => statusOf(on, n)), ["pass", undefined, "pass", "pass"], formatDoctor(on));
  assert.match(on.checks.find((c) => c.name === "Standard upto payments")!.detail, /no judge and no rating/);
  // It adds none of the fixed-price rails' lines.
  assert.equal(statusOf(on, "Standard payments"), undefined);

  const tight = await run({ payments: { upto: { enabled: true } } });
  const rent = tight.checks.find((c) => c.name === "Standard upto rent")!;
  assert.deepEqual([rent.status, tight.ok], ["warn", true]);
  assert.match(rent.detail, /about 28 at once, and payments\.upto\.maxOpenChannels allows 50/);

  const noDisk = await run({ payments: { upto: { enabled: true, maxOpenChannels: 20, file: "/nowhere/upto.jsonl" } } }, { canWrite: (directory) => directory !== dirname(resolve("/nowhere/upto.jsonl")) });
  assert.deepEqual([statusOf(noDisk, "Standard upto record"), noDisk.ok], ["fail", false]);

  // A channel pays only into the wallet's own token account, whatever recovery account escrow payouts use.
  const frozen = fakeChain(null);
  frozen.accounts.set(ata(provider.publicKey).toBase58(), tokenAccount(provider.publicKey, 2));
  const recovery = Keypair.generate().publicKey;
  frozen.accounts.set(recovery.toBase58(), tokenAccount(provider.publicKey));
  const frozenRun = await run({ payoutAccount: recovery.toBase58(), payments: { upto: { enabled: true, maxOpenChannels: 20 } } }, {}, frozen);
  assert.deepEqual([statusOf(frozenRun, "Standard upto account"), frozenRun.ok], ["fail", false], formatDoctor(frozenRun));
});

test("a System One provider's model line comes from one unpaid test decision", async () => {
  const systemOne = { upstream: { provider: "systemone", baseUrl: "http://127.0.0.1:11434/v1", model: "clef-flash" }, decision: { answers: "boolean", question: "Is this safe to act on?" }, price: { currency: "USDC", perDecision: "0.0002" }, budgets: { enabled: true } };
  const sent: { url: string; body: { model: string; questions: Record<string, { type: string }> } }[] = [];
  const answering = (status: number, body: unknown) => async (url: string, init?: { body?: string }) => { sent.push({ url, body: init?.body ? JSON.parse(init.body) : undefined }); return { ok: status === 200, status, json: async () => body }; };
  const run = (fetchImpl: unknown) => runDoctor({ config: config(systemOne as never), chain: fakeChain(null), key, fetchImpl: fetchImpl as never, canWrite: () => true });
  const good = await run(answering(200, { model: "clef-flash:9b", answers: { decision: { type: "noul", noul: 0.93 } } }));
  const line = good.checks.find((c) => c.name === "Model")!;
  assert.equal(line.status, "pass", line.detail);
  assert.match(line.detail, /clef-flash answered a test decision in \d+ ms, with probabilities/);
  const asked = sent.find((r) => r.url.endsWith("/systemone"))!;
  assert.equal(asked.url, "http://127.0.0.1:11434/v1/systemone");
  assert.deepEqual([asked.body.model, asked.body.questions.decision.type], ["clef-flash", "noul"]);
  assert.equal(good.checks.some((c) => c.name === "Cold start"), false, "no chat request is sent to a decision model");
  // A chat model at that address answers something else: a failure that says what was expected.
  const wrongShape = (await run(answering(200, { answers: { decision: { type: "noul", noul: "yes" } } }))).checks.find((c) => c.name === "Model")!;
  assert.equal(wrongShape.status, "fail");
  assert.match(wrongShape.detail, /not with a probability from 0 to 1/);
  const missing = (await run(answering(404, {}))).checks.find((c) => c.name === "Model")!;
  assert.equal(missing.status, "fail");
  assert.match(missing.fix!, /new enough to serve \/v1\/systemone/);
  const down = (await run(async () => { throw new Error("ECONNREFUSED"); })).checks.find((c) => c.name === "Model")!;
  assert.match(down.detail, /could not be reached/);
});
