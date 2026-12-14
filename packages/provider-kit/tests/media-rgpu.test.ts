import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseProviderConfig } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { createMediaDesk } from "../src/media.js";
import { mockPng, mockWav } from "../src/media-adapters.js";
import { createRgpuAdapter, rgpuJob, type RgpuConfig } from "../src/media-rgpu.js";
import type { UpstreamCaller, UpstreamRequest } from "../src/upstream.js";
import { configFile, fakeChain, provider } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "rap-rgpu-"));
const BASE = "http://127.0.0.1:8777";
const IMAGE = { type: "rgpu", baseUrl: BASE, model: "z-image-turbo", sizes: ["1024x1024", "768x1344"], pollSeconds: 0.2 };
const VIDEO = { type: "rgpu", baseUrl: BASE, model: "wan22-t2v-14b", fps: 16, pollSeconds: 0.2 };
const SPEECH = { type: "rgpu", baseUrl: BASE, model: "kokoro-82m", voices: ["af_bella", "am_michael"], pollSeconds: 0.2 };

function parse(kind: "image" | "video" | "speech", adapter: Record<string, unknown>, limits?: Record<string, unknown>, env: Record<string, string> = {}) {
  const price = kind === "image" ? { currency: "USDC", perImage: "0.015" } : { currency: "USDC", perSecond: "0.05" };
  return parseProviderConfig(configFile({ upstream: undefined, price, budgets: { enabled: true }, media: { kind, adapter, limits: { ...(kind === "image" ? { maxCount: 1 } : {}), ...(kind === "video" ? { maxSeconds: 3 } : {}), ...limits }, results: { dir: tmp() } } } as never), env);
}
function adapterConfig(kind: "image" | "video" | "speech", adapter: Record<string, unknown>, env: Record<string, string> = {}): RgpuConfig {
  const parsed = parse(kind, adapter, undefined, env);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
  return parsed.config.media!.adapter as RgpuConfig;
}

const JOB = "20261214-010203-456";
type Call = { method: string; path: string; headers: Record<string, string>; body?: Record<string, unknown> };
/** An rgpu that finishes the job on the `readyAfter`-th poll, with these outputs. */
function fakeRgpu(options: { submitStatus?: number; readyAfter?: number; final?: string; outputs?: string[]; files?: Record<string, Uint8Array>; busyDeletes?: number }) {
  const calls: Call[] = [];
  let polls = 0;
  let busy = options.busyDeletes ?? 0;
  const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => (body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body))).slice().buffer as ArrayBuffer });
  const fetchImpl = async (url: string, init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => {
    const path = url.replace(BASE, "");
    calls.push({ method: init.method, path, headers: init.headers ?? {}, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    if (init.signal?.aborted) throw new Error("aborted");
    if (init.method === "POST" && path === "/jobs") return (options.submitStatus ?? 201) === 201 ? respond(201, { id: JOB, status: "queued" }) : respond(options.submitStatus!, { error: "z-image-turbo is not installed on this server at C:\\rgpu\\secret" });
    if (init.method === "GET" && path === `/jobs/${JOB}`) {
      polls += 1;
      const done = polls >= (options.readyAfter ?? 1);
      return respond(200, { id: JOB, status: done ? (options.final ?? "ready") : "running", outputs: done ? (options.outputs ?? []) : [] });
    }
    if (init.method === "GET" && path.startsWith(`/jobs/${JOB}/files/`)) {
      const name = decodeURIComponent(path.slice(`/jobs/${JOB}/files/`.length));
      return options.files?.[name] ? respond(200, options.files[name]) : respond(404, { error: "no" });
    }
    if (init.method === "POST" && path === `/jobs/${JOB}/cancel`) return respond(200, { id: JOB, status: "cancelled" });
    if (init.method === "DELETE" && path === `/jobs/${JOB}`) {
      if (busy > 0) {
        busy -= 1;
        return respond(409, { error: "still running" });
      }
      return respond(200, { deleted: JOB });
    }
    return respond(404, {});
  };
  return { calls, fetchImpl: fetchImpl as never };
}
const run = { signal: new AbortController().signal, maxFileBytes: 1_000_000 };

test("an rgpu job carries the prompt as data, the model, keep, and only the parameters the job sets", () => {
  const prompt = 'a garden"; rm -rf / $(whoami)';
  assert.deepEqual(rgpuJob(adapterConfig("image", IMAGE), { kind: "image", prompt, count: 1, size: "768x1344" }), { kind: "image", model: "z-image-turbo", prompt, params: { width: 768, height: 1344 }, keep: true });
  assert.deepEqual(rgpuJob(adapterConfig("image", IMAGE), { kind: "image", prompt, count: 1 }).params, {});
  assert.deepEqual(rgpuJob(adapterConfig("video", VIDEO), { kind: "video", prompt, seconds: 3 }).params, { frames: 49 });
  assert.deepEqual(rgpuJob(adapterConfig("speech", SPEECH), { kind: "speech", prompt, voice: "am_michael" }).params, { voice: "am_michael" });
});

test("an rgpu config that could misfire is refused, with the reason", () => {
  const errors = (kind: "image" | "video" | "speech", adapter: Record<string, unknown>, limits?: Record<string, unknown>) => {
    const parsed = parse(kind, adapter, limits);
    return parsed.ok ? "" : parsed.errors.join("; ");
  };
  assert.match(errors("image", { ...IMAGE, model: undefined }), /media.adapter.model: required/);
  assert.match(errors("image", { ...IMAGE, model: "../etc" }), /media.adapter.model: required/);
  assert.match(errors("image", IMAGE, { maxCount: 2 }), /maxCount: set it to 1; rgpu makes one image a job/);
  assert.match(errors("video", { ...VIDEO, fps: undefined }), /media.adapter.fps: required for video/);
  assert.match(errors("image", { ...IMAGE, fps: 16 }), /media.adapter.fps: only for video/);
  assert.match(errors("image", { ...IMAGE, voices: ["a"] }), /voices: only for a speech provider/);
  assert.match(errors("image", { ...IMAGE, tokenEnv: "lower" }), /tokenEnv: must be the name of an environment variable/);
  assert.match(errors("image", { ...IMAGE, workflow: {} }), /media.adapter: unknown setting "workflow"|workflow/);
  // The token comes from the environment, never the file.
  assert.equal(adapterConfig("image", IMAGE, { RGPU_TOKEN: "s3cret" }).token, "s3cret");
  assert.equal(adapterConfig("image", { ...IMAGE, tokenEnv: "MY_RGPU" }, { MY_RGPU: "other" }).token, "other");
});

test("the adapter submits a kept job, follows it, takes only its own result files, then deletes it from rgpu", async () => {
  const config = adapterConfig("image", IMAGE, { RGPU_TOKEN: "s3cret" });
  const png = mockPng(4, 4, [1, 2, 3]);
  const rgpu = fakeRgpu({ readyAfter: 3, outputs: ["rgpu-x.md", "../job.json", "rgpu-x-1.png"], files: { "rgpu-x-1.png": png } });
  const [file] = await createRgpuAdapter(config, rgpu.fetchImpl).run({ kind: "image", prompt: "a kite", count: 1 }, run);
  assert.deepEqual(file, png);
  assert.deepEqual(rgpu.calls.map((c) => `${c.method} ${c.path}`), ["POST /jobs", `GET /jobs/${JOB}`, `GET /jobs/${JOB}`, `GET /jobs/${JOB}`, `GET /jobs/${JOB}/files/rgpu-x-1.png`, `DELETE /jobs/${JOB}`]);
  assert.equal(rgpu.calls[0]!.body!.keep, true);
  assert.ok(rgpu.calls.every((c) => c.headers.authorization === "Bearer s3cret"));
});

test("a job rgpu refuses, fails or loses fails without passing on rgpu's details, and is cleaned up", async () => {
  const config = adapterConfig("image", IMAGE);
  const refused = fakeRgpu({ submitStatus: 503 });
  await assert.rejects(createRgpuAdapter(config, refused.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, run), (error: Error) => error.message === "rgpu did not take the job (503)" && !/secret|installed/.test(error.message));
  const failed = fakeRgpu({ final: "failed" });
  await assert.rejects(createRgpuAdapter(config, failed.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, run), /rgpu could not finish the job/);
  assert.ok(failed.calls.some((c) => c.method === "DELETE"));
  const empty = fakeRgpu({ outputs: ["rgpu-x.md"] });
  await assert.rejects(createRgpuAdapter(config, empty.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, run), /made no image file/);
  assert.ok(empty.calls.some((c) => c.method === "DELETE"));
  const taildropped = fakeRgpu({ final: "delivered" });
  await assert.rejects(createRgpuAdapter(config, taildropped.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, run), /did not keep the job's result/);
});

test("a job past its time limit is cancelled on rgpu and deleted once rgpu lets go of it", async () => {
  const config = adapterConfig("video", VIDEO);
  const rgpu = fakeRgpu({ readyAfter: 1_000, busyDeletes: 2 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(createRgpuAdapter(config, rgpu.fetchImpl).run({ kind: "video", prompt: "x", seconds: 1 }, { signal: controller.signal, maxFileBytes: 1_000_000 }), /ran past this provider's time limit/);
  const tail = rgpu.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(tail, ["POST /jobs", `POST /jobs/${JOB}/cancel`, `DELETE /jobs/${JOB}`, `DELETE /jobs/${JOB}`, `DELETE /jobs/${JOB}`]);
});

test("through the desk: an rgpu speech job is billed on the WAV's measured length", async () => {
  const parsed = parse("speech", SPEECH);
  assert.ok(parsed.ok);
  const media = parsed.config.media!;
  const rgpu = fakeRgpu({ readyAfter: 2, outputs: ["rgpu-x-1.wav"], files: { "rgpu-x-1.wav": mockWav(1.5) } });
  const desk = createMediaDesk({ media, publicUrl: "http://localhost:8787", adapter: createRgpuAdapter(media.adapter as RgpuConfig, rgpu.fetchImpl) });
  const caller: UpstreamCaller = { payment: "budget", account: provider.publicKey.toBase58(), createdSlot: "100", payer: provider.publicKey.toBase58() };
  const send = async (instruction: Record<string, unknown>) => {
    const request: UpstreamRequest = { model: "m", messages: [{ role: "user", content: JSON.stringify(instruction) }], max_tokens: 100_000, caller };
    const answer = (await desk.upstream.createChatCompletion(request)) as { choices: [{ message: { content: string } }]; usage: { completion_tokens: number } };
    return { content: JSON.parse(answer.choices[0].message.content) as Record<string, any>, tokens: answer.usage.completion_tokens };
  };
  const started = await send({ action: "start", job: { prompt: "Hello from a kept rgpu job.", voice: "am_michael" } });
  assert.equal(started.tokens, 0);
  await desk.idle();
  const collected = await send({ action: "collect", task: started.content.task });
  assert.equal(collected.tokens, 1_500);
  assert.equal(collected.content.files[0].type, "audio/wav");
  assert.equal((rgpu.calls[0]!.body!.params as { voice: string }).voice, "am_michael");
});

test("doctor checks rgpu offers the model within its limits, and runs no job", async () => {
  const doctor = async (kind: "image" | "video", adapter: Record<string, unknown>, health: Record<string, unknown> | number, limits?: Record<string, unknown>) => {
    const parsed = parse(kind, adapter, limits);
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
    const asked: string[] = [];
    const result = await runDoctor({
      config: parsed.config, chain: fakeChain(null), key: { ok: true } as never, canWrite: () => true, reach: { getJson: async () => ({ status: 200, body: {} }) } as never,
      fetchImpl: async (url, init) => {
        asked.push(`${init?.method ?? "GET"} ${url}`);
        if (url === `${BASE}/health`) return typeof health === "number" ? { ok: false, status: health } : { ok: true, status: 200, json: async () => health };
        return { ok: false, status: 404 };
      },
    });
    assert.ok(asked.every((line) => !line.includes("/jobs")));
    return result.checks.find((c) => c.name === "Media model")!;
  };
  const models = { image: { "z-image-turbo": { params: { width: 1024, height: 1024 } } }, video: { "wan22-t2v-14b": { params: { frames: 81 } } } };
  const good = await doctor("image", { ...IMAGE, sizes: ["1024x1024"] }, { jobs: { queued: 2, running: 1 }, models });
  assert.equal(good.status, "pass");
  assert.match(good.detail, /rgpu offers z-image-turbo \(1 running, 2 waiting\)\. No test job was run/);
  assert.match((await doctor("image", IMAGE, { jobs: {}, models })).detail, /will not make 768x1344/);
  assert.match((await doctor("image", { ...IMAGE, model: "sdxl" }, { jobs: {}, models })).detail, /does not offer sdxl for image/);
  assert.equal((await doctor("video", VIDEO, { jobs: {}, models })).status, "pass");
  assert.match((await doctor("video", VIDEO, { jobs: {}, models }, { maxSeconds: 6 })).detail, /makes at most 81 frames, under 6 s at 16 fps/);
  assert.match((await doctor("image", IMAGE, 401)).detail, /refused the kit's token/);
  assert.match((await doctor("image", IMAGE, 500)).detail, /did not answer/);
});
