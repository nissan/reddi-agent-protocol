import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseProviderConfig } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { providerMetadata } from "../src/handler.js";
import { createMediaDesk } from "../src/media.js";
import { commandWorkDir } from "../src/media-adapters.js";
import { commandEnv, createCommandAdapter, type CommandConfig } from "../src/media-command.js";
import type { UpstreamCaller, UpstreamRequest } from "../src/upstream.js";
import { configFile, fakeChain, provider } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "rap-command-"));
const NODE = process.execPath;
/** Windows programs need SystemRoot to start; the adapter passes it on by default. */
const SYSTEM = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
const run = (ms = 20_000) => ({ signal: AbortSignal.timeout(ms), maxFileBytes: 1024 * 1024 });

/** Writes a small Node program and returns its path: the provider's "model". */
function program(body: string): string {
  const file = join(tmp(), "make.cjs");
  writeFileSync(
    file,
    `const fs = require("node:fs"); const path = require("node:path");
const job = JSON.parse(fs.readFileSync(process.env.RAP_JOB_FILE, "utf8"));
const out = process.env.RAP_OUT_DIR;
/** A quiet 16-bit mono WAV at 8 kHz. */
function wav(seconds) {
  const n = Math.round(seconds * 8000); const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0, "latin1"); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36, "latin1"); b.writeUInt32LE(n * 2, 40);
  return b;
}
${body}`,
  );
  return file;
}

function parse(kind: "speech" | "image" | "video", adapter: Record<string, unknown>, dir = tmp()) {
  const price = kind === "image" ? { currency: "USDC", perImage: "0.015" } : { currency: "USDC", perSecond: "0.02" };
  return parseProviderConfig(configFile({ upstream: undefined, price, budgets: { enabled: true }, media: { kind, adapter: { type: "command", ...adapter }, results: { dir } } } as never), {});
}
function adapterConfig(kind: "speech" | "image" | "video", adapter: Record<string, unknown>): CommandConfig {
  const parsed = parse(kind, adapter);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
  return parsed.config.media!.adapter as CommandConfig;
}
const errorsOf = (kind: "speech" | "image" | "video", adapter: Record<string, unknown>) => {
  const parsed = parse(kind, adapter);
  return parsed.ok ? "" : parsed.errors.join("\n");
};

test("a command config that could run the wrong thing is refused, with the reason", () => {
  assert.equal(errorsOf("speech", { command: NODE, args: ["make.cjs", "{job}", "--out={out}"], env: { HF_HOME: "/models" }, passEnv: ["CUDA_VISIBLE_DEVICES"], voices: ["amy"] }), "");
  assert.match(errorsOf("speech", { command: "python3" }), /command: must be the full path of the program/);
  assert.match(errorsOf("speech", { command: "./make.sh" }), /command: must be the full path/);
  assert.match(errorsOf("speech", {}), /command: must be the full path/);
  assert.match(errorsOf("speech", { command: "C:\\tools\\make.bat" }), /needs a shell, which the kit never uses/);
  // The prompt has no placeholder: it never goes on the command line.
  assert.match(errorsOf("speech", { command: NODE, args: ["--text", "{prompt}"] }), /\{prompt\} is not a placeholder.*the prompt is never put on the command line/);
  assert.match(errorsOf("speech", { command: NODE, args: "make.cjs" }), /args: must be a list/);
  assert.match(errorsOf("speech", { command: NODE, cwd: "models" }), /cwd: must be the full path/);
  // The kit's own keys and settings are never handed over, by either route.
  assert.match(errorsOf("speech", { command: NODE, passEnv: ["RAP_PROVIDER_KEYPAIR_PATH"] }), /RAP_PROVIDER_KEYPAIR_PATH holds the kit's own settings or keys/);
  assert.match(errorsOf("speech", { command: NODE, passEnv: ["SOLANA_RPC_URL"] }), /never handed to a program/);
  assert.match(errorsOf("speech", { command: NODE, passEnv: ["UPSTREAM_API_KEY"] }), /never handed to a program/);
  assert.match(errorsOf("speech", { command: NODE, env: { MEDIA_API_KEY: "x" } }), /a name the kit itself uses/);
  assert.match(errorsOf("speech", { command: NODE, shell: true }), /media\.adapter\.shell: not a setting this kit knows/);
  assert.match(errorsOf("image", { command: NODE, voices: ["amy"] }), /voices: only for a speech provider/);
  assert.match(errorsOf("speech", { command: NODE, sizes: ["512x512"] }), /sizes: only for an image provider/);
});

test("S11: a prompt full of shell characters reaches the program only as data", async () => {
  const marker = join(tmp(), "pwned");
  const prompt = `"; touch ${marker}; $(touch ${marker}) \`touch ${marker}\` | tee ${marker} & echo > ${marker} {out} {job} %PATH% \n --evil -rf /`;
  const script = program(`fs.writeFileSync(path.join(out, "out-1.wav"), JSON.stringify({ argv: process.argv.slice(2), prompt: job.prompt, kind: job.kind, voice: job.voice, env: Object.keys(process.env) }));`);
  const config = adapterConfig("speech", { command: NODE, args: [script, "{job}", "--out={out}"], voices: ["amy"] });
  const work = join(tmp(), "work");
  const [file] = await createCommandAdapter(config, work, { env: { PATH: process.env.PATH, ...SYSTEM } }).run({ kind: "speech", prompt, voice: "amy" }, run());
  const seen = JSON.parse(new TextDecoder().decode(file!)) as { argv: string[]; prompt: string; voice: string };
  // Byte for byte what the buyer sent, and nothing of it on the command line.
  assert.equal(seen.prompt, prompt);
  assert.equal(seen.voice, "amy");
  assert.equal(seen.argv.length, 2);
  assert.match(seen.argv[0]!, /job\.json$/);
  assert.match(seen.argv[1]!, /^--out=.*out$/);
  assert.ok(seen.argv.every((arg) => !arg.includes("touch") && !arg.includes("evil")));
  assert.equal(existsSync(marker), false);
  // The job's folder, prompt included, is gone when the job ends.
  assert.deepEqual(readdirSync(work).filter((name) => name.startsWith("job-")), []);
});

test("S11: the program gets a small environment, without the kit's keys", async () => {
  const script = program(`fs.writeFileSync(path.join(out, "out-1.wav"), JSON.stringify(process.env));`);
  const config = adapterConfig("speech", { command: NODE, args: [script], env: { MODEL_DIR: "/models" }, passEnv: ["CUDA_VISIBLE_DEVICES"] });
  const kitEnv = { PATH: process.env.PATH, ...SYSTEM, HOME: "/home/p", RAP_PROVIDER_KEYPAIR_PATH: "/secret/key.json", SOLANA_RPC_URL: "https://rpc.example/?api-key=abc", UPSTREAM_API_KEY: "sk-1", MEDIA_API_KEY: "sk-2", ANTHROPIC_API_KEY: "sk-3", CUDA_VISIBLE_DEVICES: "1", OTHER: "x" };
  const [file] = await createCommandAdapter(config, join(tmp(), "work"), { env: kitEnv }).run({ kind: "speech", prompt: "hello" }, run());
  const seen = JSON.parse(new TextDecoder().decode(file!)) as Record<string, string>;
  assert.equal(seen.MODEL_DIR, "/models");
  assert.equal(seen.CUDA_VISIBLE_DEVICES, "1");
  assert.equal(seen.HOME, "/home/p");
  assert.match(seen.RAP_JOB_FILE!, /job\.json$/);
  for (const name of ["RAP_PROVIDER_KEYPAIR_PATH", "SOLANA_RPC_URL", "UPSTREAM_API_KEY", "MEDIA_API_KEY", "ANTHROPIC_API_KEY", "OTHER"]) assert.equal(seen[name], undefined, name);
  assert.doesNotMatch(JSON.stringify(seen), /sk-|api-key|secret/);
  assert.deepEqual(Object.keys(commandEnv(config, kitEnv)).filter((name) => name !== "SystemRoot").sort(), ["CUDA_VISIBLE_DEVICES", "HOME", "MODEL_DIR", "PATH"]);
});

test("S11: files outside the out folder, links, folders and other types are ignored", async () => {
  const outside = join(tmp(), "secret.png");
  writeFileSync(outside, "the provider's own file");
  const script = program(`
fs.writeFileSync(path.join(out, "..", "escaped.png"), "outside");
fs.writeFileSync(path.join(out, "..", "..", "escaped-further.png"), "outside");
try { fs.symlinkSync(${JSON.stringify(outside)}, path.join(out, "a-link.png")); } catch {}
fs.mkdirSync(path.join(out, "b-folder.png"));
fs.mkdirSync(path.join(out, "sub")); fs.writeFileSync(path.join(out, "sub", "inner.png"), "nested");
fs.writeFileSync(path.join(out, "page.html"), "<script>alert(1)</script>");
fs.writeFileSync(path.join(out, "c.svg"), "<svg/>");
fs.writeFileSync(path.join(out, ".hidden.png"), "hidden");
fs.writeFileSync(path.join(out, "z-real.png"), "real one");
fs.writeFileSync(path.join(out, "y-real.PNG"), "real two");
fs.writeFileSync(path.join(out, "x-extra.png"), "a third the buyer did not ask for");`);
  const config = adapterConfig("image", { command: NODE, args: [script] });
  const work = join(tmp(), "work");
  const files = await createCommandAdapter(config, work).run({ kind: "image", prompt: "x", count: 2 }, run());
  // Two were asked for: the first two plain image files by name, nothing else.
  assert.deepEqual(files.map((bytes) => new TextDecoder().decode(bytes)), ["a third the buyer did not ask for", "real two"]);
  assert.equal(readFileSync(outside, "utf8"), "the provider's own file");

  // Nothing usable in the folder: the job fails, so nothing is charged.
  const none = adapterConfig("image", { command: NODE, args: [program(`fs.writeFileSync(path.join(out, "..", "escaped.png"), "outside"); fs.writeFileSync(path.join(out, "notes.txt"), "no image");`)] });
  await assert.rejects(createCommandAdapter(none, work).run({ kind: "image", prompt: "x", count: 1 }, run()), /the provider's program wrote no image file/);
});

test("S11: a program that runs too long is stopped at the time limit, with what it started", async () => {
  const survivor = join(tmp(), "still-running");
  // The program starts a child of its own that would write a file two seconds later, then waits a minute.
  const script = program(`
require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(" + JSON.stringify(${JSON.stringify(survivor)}) + ", 'x'), 2000)"], { stdio: "ignore" });
setTimeout(() => {}, 60000);`);
  const config = adapterConfig("video", { command: NODE, args: [script] });
  const work = join(tmp(), "work");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 700);
  const started = Date.now();
  await assert.rejects(createCommandAdapter(config, work).run({ kind: "video", prompt: "x", seconds: 1 }, { signal: controller.signal, maxFileBytes: 1024 * 1024 }), /the job ran past this provider's time limit/);
  assert.ok(Date.now() - started < 10_000);
  await new Promise((done) => setTimeout(done, 2_500));
  assert.equal(existsSync(survivor), false, "the program's own child was stopped with it");
});

test("a program that fails, cannot start or writes too much fails the job without passing on its words", async () => {
  const work = join(tmp(), "work");
  const failing = adapterConfig("speech", { command: NODE, args: [program(`console.error("CUDA out of memory at /home/me/models/secret.safetensors, prompt was: " + job.prompt); process.exit(3);`)] });
  await assert.rejects(createCommandAdapter(failing, work).run({ kind: "speech", prompt: "a private script" }, run()), (error: Error) => {
    assert.equal(error.message, "the provider's program could not make the result");
    return true;
  });
  // The operator can read why, in a file only they can open.
  assert.match(readFileSync(join(work, "last-error.txt"), "utf8"), /exit 3\n[\s\S]*CUDA out of memory/);

  const missing = adapterConfig("speech", { command: join(tmp(), "no-such-program") });
  await assert.rejects(createCommandAdapter(missing, work).run({ kind: "speech", prompt: "x" }, run()), /the provider's program could not be started/);

  const big = adapterConfig("speech", { command: NODE, args: [program(`fs.writeFileSync(path.join(out, "out.wav"), Buffer.alloc(5000));`)] });
  await assert.rejects(createCommandAdapter(big, work).run({ kind: "speech", prompt: "x" }, { signal: AbortSignal.timeout(20_000), maxFileBytes: 4_000 }), /larger than this provider's file limit/);

  // One that keeps writing is stopped while it runs, not at the time limit.
  const filling = adapterConfig("speech", { command: NODE, args: [program(`fs.writeFileSync(path.join(out, "out.wav"), Buffer.alloc(3 * 1024 * 1024)); setTimeout(() => {}, 60000);`)] });
  const started = Date.now();
  await assert.rejects(createCommandAdapter(filling, work, { watchMs: 100 }).run({ kind: "speech", prompt: "x" }, { signal: AbortSignal.timeout(30_000), maxFileBytes: 1024 * 1024 }), /larger than this provider's file limit/);
  assert.ok(Date.now() - started < 15_000);
  assert.deepEqual(readdirSync(work).filter((name) => name.startsWith("job-")), []);
});

test("through the desk: a command speech job is billed on the file's measured length, and a bad file costs nothing", async () => {
  const dir = tmp();
  // The program claims nothing: the kit measures the WAV it wrote (1.5 s).
  const good = parse("speech", { command: NODE, args: [program(`fs.writeFileSync(path.join(out, "speech.wav"), wav(1.5));`)], voices: ["amy", "joe"] }, dir);
  assert.ok(good.ok, good.ok ? "" : good.errors.join("; "));
  const caller: UpstreamCaller = { payment: "budget", account: provider.publicKey.toBase58(), createdSlot: "100", payer: provider.publicKey.toBase58() };
  const sender = (desk: ReturnType<typeof createMediaDesk>) => async (instruction: Record<string, unknown>) => {
    const request: UpstreamRequest = { model: "m", messages: [{ role: "user", content: JSON.stringify(instruction) }], max_tokens: 100_000, caller };
    const answer = (await desk.upstream.createChatCompletion(request)) as { choices: [{ message: { content: string } }]; usage: { completion_tokens: number } };
    return { content: JSON.parse(answer.choices[0].message.content) as Record<string, any>, tokens: answer.usage.completion_tokens };
  };
  // A folder a stopped provider left behind is cleared at start.
  const stale = join(commandWorkDir(good.config.media!), "job-stale");
  mkdirSync(join(stale, "out"), { recursive: true });
  writeFileSync(join(stale, "job.json"), JSON.stringify({ prompt: "an old prompt" }));
  const desk = createMediaDesk({ media: good.config.media!, publicUrl: "http://localhost:8787" });
  assert.equal(existsSync(stale), false);
  const send = sender(desk);
  await assert.rejects(send({ action: "start", job: { prompt: "Hello there.", voice: "eve" } }), /job\.voice must be one of amy, joe/);
  const started = await send({ action: "start", job: { prompt: "Hello there.", voice: "joe" } });
  assert.equal(started.tokens, 0);
  await desk.idle();
  const collected = await send({ action: "collect", task: started.content.task });
  assert.equal(collected.tokens, 1_500);
  assert.equal(collected.content.files[0].type, "audio/wav");
  // The listing names the voices, and nothing of the program.
  const metadata = JSON.stringify(providerMetadata(good.config));
  assert.match(metadata, /amy/);
  assert.ok(!metadata.includes("make.cjs") && !metadata.includes(JSON.stringify(NODE).slice(1, -1)));

  // A file with the right name that is not audio: the job fails and collect charges nothing.
  const bad = parse("speech", { command: NODE, args: [program(`fs.writeFileSync(path.join(out, "speech.wav"), "<html>not audio</html>");`)] }, tmp());
  assert.ok(bad.ok);
  const badDesk = createMediaDesk({ media: bad.config.media!, publicUrl: "http://localhost:8787" });
  const badSend = sender(badDesk);
  await assert.rejects(badSend({ action: "start", job: { prompt: "Hello.", voice: "amy" } }), /one voice: leave job\.voice out/);
  const second = await badSend({ action: "start", job: { prompt: "Hello." } });
  await badDesk.idle();
  const status = await badSend({ action: "status", task: second.content.task });
  assert.equal(status.content.status, "failed");
  assert.equal(status.tokens, 0);
  await assert.rejects(badSend({ action: "collect", task: second.content.task }));
});

test("doctor runs one test job through the program, and says where to look when it fails", async () => {
  const doctor = (adapter: Record<string, unknown>) => {
    const parsed = parse("speech", adapter);
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
    return runDoctor({ config: parsed.config, chain: fakeChain(null), key: { ok: true } as never, canWrite: () => true, reach: { getJson: async () => ({ status: 200, body: {} }) } as never, fetchImpl: async () => ({ ok: false, status: 404 }) });
  };
  const good = (await doctor({ command: NODE, args: [program(`fs.writeFileSync(path.join(out, "speech.wav"), wav(1));`)] })).checks.find((c) => c.name === "Media test job")!;
  assert.equal(good.status, "pass");
  assert.match(good.detail, /1 s of speech/);
  const failing = (await doctor({ command: NODE, args: [program(`process.exit(1);`)] })).checks.find((c) => c.name === "Media test job")!;
  assert.equal(failing.status, "fail");
  assert.match(failing.fix!, /last-error\.txt/);
  const gone = (await doctor({ command: join(tmp(), "no-such-program") })).checks.find((c) => c.name === "Media model")!;
  assert.equal(gone.status, "fail");
  assert.match(gone.detail, /is not there/);
});

test("a media price is worded per second or per image, not per million units", async () => {
  const { mediaPriceText } = await import("../src/media-config.js");
  assert.equal(mediaPriceText("speech", "20", "USDC"), "0.02 USDC a second");
  assert.equal(mediaPriceText("video", "100", "USDC"), "0.1 USDC a second");
  assert.equal(mediaPriceText("video", "2500", "USDC"), "2.5 USDC a second");
  assert.equal(mediaPriceText("speech", "0.5", "USDC"), "0.0005 USDC a second");
  assert.equal(mediaPriceText("image", "15000", "USDC"), "0.015 USDC an image");
  assert.equal(mediaPriceText("image", "1000000", "USDC"), "1 USDC an image");
  assert.equal(mediaPriceText("image", "12500000", "USDC"), "12.5 USDC an image");
});
