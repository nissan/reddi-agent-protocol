/**
 * The rgpu adapter: images, video and speech from rgpu running on the same
 * machine, through rgpu's own queue and GPU gate.
 *
 * A provider that already runs rgpu (one job at a time on the card, the
 * other engine's models evicted before each switch) names an rgpu model, and
 * each paid job waits its turn behind the provider's own renders instead of
 * reaching ComfyUI around them. The kit submits the job with `keep`, so the
 * outputs stay on rgpu instead of going out by Taildrop, follows it, fetches
 * its files and then deletes the job from rgpu.
 *
 * What it will not do: send buyer text anywhere but the job's prompt, fetch
 * from any address but the configured one, fetch a file the job's own record
 * does not name, or cancel a job that is not its own.
 */
import { UpstreamError } from "./upstream.js";
import { readLimited, type CheckedJob, type MediaAdapter } from "./media-adapters.js";
import type { MediaAdapterConfig } from "./media-config.js";

export type RgpuConfig = Extract<MediaAdapterConfig, { type: "rgpu" }>;

type RgpuFetch = (url: string, init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; body?: ReadableStream<Uint8Array> | null; arrayBuffer(): Promise<ArrayBuffer> }>;

/** rgpu's job ids: the UTC time to the millisecond. */
const JOB_ID = /^[0-9]{8}-[0-9]{6}-[0-9]{3}$/;
/** rgpu's output names: no path parts. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const EXTENSIONS = { speech: ["wav", "flac"], image: ["png", "jpg", "jpeg", "webp"], video: ["mp4"] } as const;
/** Job records are small JSON. */
const JSON_LIMIT = 1024 * 1024;

/** The rgpu job for a checked job: kind, model, prompt and only the parameters the job sets. */
export function rgpuJob(config: RgpuConfig, job: CheckedJob): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (job.kind === "speech" && job.voice) params.voice = job.voice;
  if (job.kind === "image" && job.size) {
    const [width, height] = job.size.split("x").map(Number) as [number, number];
    params.width = width;
    params.height = height;
  }
  // One frame more than seconds x fps: video models count the first frame.
  if (job.kind === "video" && config.fps) params.frames = job.seconds * config.fps + 1;
  return { kind: job.kind, model: config.model, prompt: job.prompt, params, keep: true };
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export function createRgpuAdapter(config: RgpuConfig, fetchImpl: RgpuFetch = fetch as unknown as RgpuFetch): MediaAdapter {
  const late = "the job ran past this provider's time limit";
  const auth: Record<string, string> = config.token ? { authorization: `Bearer ${config.token}` } : {};
  const call = async (method: "GET" | "POST" | "DELETE", path: string, body: unknown, signal: AbortSignal | undefined, limit: number) => {
    let response: Awaited<ReturnType<RgpuFetch>>;
    try {
      response = await fetchImpl(`${config.baseUrl}${path}`, { method, headers: { ...auth, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}) });
    } catch {
      // The cause is not passed on: it can carry the address or the token.
      throw new UpstreamError(signal?.aborted ? late : "rgpu could not be reached");
    }
    return { ok: response.ok, status: response.status, bytes: await readLimited(response, response.ok ? limit : JSON_LIMIT).catch(() => new Uint8Array()) };
  };
  const json = (bytes: Uint8Array): Record<string, unknown> => {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // falls through
    }
    throw new UpstreamError("rgpu's answer was not a job record");
  };

  /** Cancels this job if it is still waiting or running, then removes it and its files from rgpu. Best effort. */
  async function forget(jobId: string, cancel: boolean): Promise<void> {
    const giveUp = AbortSignal.timeout(5_000);
    try {
      if (cancel) await call("POST", `/jobs/${jobId}/cancel`, {}, giveUp, JSON_LIMIT);
      // A cancelled running job finishes at the worker's next poll; until then rgpu answers 409.
      for (let tries = 0; tries < 5; tries++) {
        const deleted = await call("DELETE", `/jobs/${jobId}`, undefined, giveUp, JSON_LIMIT);
        if (deleted.status !== 409) return;
        await wait(500, giveUp);
      }
    } catch {
      // rgpu removes kept jobs itself after its keep_days.
    }
  }

  return {
    async run(job, { signal, maxFileBytes }) {
      const submitted = await call("POST", "/jobs", rgpuJob(config, job), signal, JSON_LIMIT);
      if (!submitted.ok) {
        // rgpu's own reason is about the provider's setup (model not installed, keep refused): kept from the buyer.
        throw new UpstreamError(`rgpu did not take the job (${submitted.status})`, submitted.status);
      }
      const jobId = json(submitted.bytes).id;
      if (typeof jobId !== "string" || !JOB_ID.test(jobId)) throw new UpstreamError("rgpu gave no job id");

      let record: Record<string, unknown>;
      try {
        for (;;) {
          if (signal.aborted) throw new UpstreamError(late);
          const polled = await call("GET", `/jobs/${jobId}`, undefined, signal, JSON_LIMIT);
          if (polled.ok) {
            record = json(polled.bytes);
            if (record.status === "ready") break;
            if (record.status === "failed" || record.status === "cancelled") throw new UpstreamError("rgpu could not finish the job");
            if (record.status !== "queued" && record.status !== "running") throw new UpstreamError("rgpu did not keep the job's result");
          } else if (polled.status === 404) throw new UpstreamError("rgpu lost the job");
          await wait(config.pollMs, signal);
        }
      } catch (error) {
        await forget(jobId, true);
        throw error;
      }

      try {
        const wanted = job.kind === "image" ? job.count : 1;
        const extensions: readonly string[] = EXTENSIONS[job.kind];
        const outputs = Array.isArray(record.outputs) ? record.outputs : [];
        const named = outputs.filter((name): name is string => typeof name === "string" && FILE_NAME.test(name) && extensions.includes(name.split(".").pop()!.toLowerCase()));
        if (named.length === 0) throw new UpstreamError(`rgpu's job made no ${job.kind} file`);
        const files: Uint8Array[] = [];
        for (const name of named.slice(0, wanted)) {
          const fetched = await call("GET", `/jobs/${jobId}/files/${encodeURIComponent(name)}`, undefined, signal, maxFileBytes);
          if (!fetched.ok) throw new UpstreamError("rgpu did not hand over the result file");
          files.push(fetched.bytes);
        }
        return files;
      } finally {
        await forget(jobId, false);
      }
    },
  };
}
