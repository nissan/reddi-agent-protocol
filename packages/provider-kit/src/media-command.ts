/**
 * The command adapter: speech, images or video from a program of the
 * provider's own, for models no other adapter reaches.
 *
 * For each job the kit makes a fresh folder, writes the checked job into
 * `job.json`, runs the provider's program, and takes the files the program
 * wrote into the job's `out` folder.
 *
 * What keeps a buyer's text from becoming a command: there is no shell, the
 * program and its arguments come only from the config, and the prompt is
 * never placed on the command line or in the environment. It reaches the
 * program only as a value inside `job.json`.
 *
 * What keeps the program's mistakes from being sold: only plain files (no
 * links, no folders) of the kind's own types are taken from `out`, each under
 * the size limit, and the kit measures them afterwards like any result. The
 * program is stopped, with everything it started, at the job's time limit.
 *
 * What the kit cannot do: sandbox the program. It runs as the provider's
 * user and can do whatever that user can.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UpstreamError } from "./upstream.js";
import type { CheckedJob, MediaAdapter } from "./media-adapters.js";
import type { MediaAdapterConfig, MediaKind } from "./media-config.js";

export type CommandConfig = Extract<MediaAdapterConfig, { type: "command" }>;

/** The file types a program may hand over, by kind: the ones the kit can check and measure. */
export const COMMAND_EXTENSIONS: Record<MediaKind, readonly string[]> = { speech: ["wav", "flac"], image: ["png", "jpg", "jpeg", "webp"], video: ["mp4"] };

/**
 * The parts of the kit's environment a program gets without being named in
 * `passEnv`: enough to find its libraries, its home and a temp folder. The
 * provider's key path, RPC address and API keys are not among them.
 */
export const COMMAND_BASE_ENV: readonly string[] = ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SystemRoot", "windir", "PATHEXT", "APPDATA", "LOCALAPPDATA", "ProgramData"];

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,199}$/;
/** How often the `out` folder is sized while the program runs. */
const WATCH_MS = 1_000;
/** The end of the program's error output kept for the operator. */
const STDERR_TAIL = 4_096;

export interface CommandDeps {
  /** The environment the kit runs in. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  watchMs?: number;
}

/** The environment a program is run with: the base names, the names in `passEnv`, then the config's own `env`. */
export function commandEnv(config: CommandConfig, env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  // Windows names are not case-sensitive: "Path" there is PATH.
  const find = (name: string) => (process.platform === "win32" ? Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase()) : Object.hasOwn(env, name) ? name : undefined);
  for (const name of [...COMMAND_BASE_ENV, ...config.passEnv]) {
    const key = find(name);
    if (key !== undefined && env[key] !== undefined) out[key] = env[key]!;
  }
  return { ...out, ...config.env };
}

/** Stops the program and what it started. On POSIX the program leads its own process group; on Windows taskkill takes the tree. */
function killTree(child: ChildProcess, env: Record<string, string | undefined>): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "C:\\Windows";
      try {
        spawn(join(root, "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
      } catch {
        // child.kill below still ends the program itself.
      }
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Nothing of the group is left.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * @param workRoot Where job folders are made. Each is deleted when its job ends.
 */
export function createCommandAdapter(config: CommandConfig, workRoot: string, deps: CommandDeps = {}): MediaAdapter {
  const baseEnv = deps.env ?? process.env;
  const late = "the job ran past this provider's time limit";
  /** The last failure's exit and error output, for the operator only: it can hold the prompt. */
  const note = (text: string) => {
    try {
      writeFileSync(join(workRoot, "last-error.txt"), text, { mode: 0o600 });
    } catch {
      // A note, not a result.
    }
  };

  return {
    async run(job, { signal, maxFileBytes }) {
      const extensions = COMMAND_EXTENSIONS[job.kind];
      const wanted = job.kind === "image" ? job.count : 1;
      mkdirSync(workRoot, { recursive: true, mode: 0o700 });
      const work = mkdtempSync(join(workRoot, "job-"));
      const out = join(work, "out");
      const jobFile = join(work, "job.json");
      let child: ChildProcess | undefined;
      try {
        mkdirSync(out, { mode: 0o700 });
        writeFileSync(jobFile, JSON.stringify({ ...job, out, extensions, maxFileBytes }), { mode: 0o600 });
        if (signal.aborted) throw new UpstreamError(late);
        const args = config.args.map((arg) => arg.replaceAll("{job}", jobFile).replaceAll("{out}", out));
        const env = { ...commandEnv(config, baseEnv), RAP_JOB_FILE: jobFile, RAP_OUT_DIR: out };

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let stderr = "";
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearInterval(watch);
            signal.removeEventListener("abort", onAbort);
            if (error) reject(error);
            else resolve();
          };
          const onAbort = () => {
            if (child) killTree(child, baseEnv);
            finish(new UpstreamError(late));
          };
          // A program that fills the disk is stopped before the time limit: a job needs at most `wanted` files of the limit.
          const watch = setInterval(() => {
            let total = 0;
            try {
              for (const entry of readdirSync(out, { withFileTypes: true })) if (entry.isFile()) total += statSync(join(out, entry.name)).size;
            } catch {
              return;
            }
            if (total > maxFileBytes * wanted + 1024 * 1024) {
              if (child) killTree(child, baseEnv);
              finish(new UpstreamError("the result is larger than this provider's file limit"));
            }
          }, deps.watchMs ?? WATCH_MS);
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            // No shell. `detached` makes the program lead its own process group on POSIX, so the whole group can be stopped.
            child = spawn(config.command, args, { cwd: config.cwd ?? work, env, shell: false, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
          } catch {
            finish(new UpstreamError("the provider's program could not be started"));
            return;
          }
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
          });
          child.on("error", () => {
            note(`${new Date().toISOString()} could not start ${config.command}\n`);
            finish(new UpstreamError("the provider's program could not be started"));
          });
          child.on("close", (code, killedBy) => {
            if (code === 0) return finish();
            if (!settled) note(`${new Date().toISOString()} exit ${code ?? killedBy}\n${stderr}`);
            // The program's own words can name files, models and the prompt: not passed on.
            finish(new UpstreamError("the provider's program could not make the result"));
          });
        });

        const names = readdirSync(out, { withFileTypes: true })
          .filter((entry) => entry.isFile() && FILE_NAME.test(entry.name) && extensions.includes(entry.name.split(".").pop()!.toLowerCase()))
          .map((entry) => entry.name)
          .sort();
        if (names.length === 0) throw new UpstreamError(`the provider's program wrote no ${job.kind} file`);
        const files: Uint8Array[] = [];
        for (const name of names.slice(0, wanted)) {
          let fd: number | undefined;
          try {
            // A link swapped in after the listing is not followed (POSIX; Windows has no such flag, and the listing already left links out).
            fd = openSync(join(out, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            const stat = fstatSync(fd);
            if (!stat.isFile()) throw new UpstreamError("the provider's program wrote something that is not a file");
            if (stat.size > maxFileBytes) throw new UpstreamError("the result is larger than this provider's file limit");
            const bytes = new Uint8Array(stat.size);
            let read = 0;
            while (read < stat.size) {
              const n = readSync(fd, bytes, read, stat.size - read, read);
              if (n === 0) break;
              read += n;
            }
            files.push(read === stat.size ? bytes : bytes.subarray(0, read));
          } catch (error) {
            if (error instanceof UpstreamError) throw error;
            throw new UpstreamError("the provider's program wrote a file that could not be read");
          } finally {
            if (fd !== undefined) closeSync(fd);
          }
        }
        return files;
      } finally {
        // Anything the program left running goes with the job, and so does the job's folder, prompt included.
        if (child) killTree(child, baseEnv);
        try {
          rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // A file still held on Windows: the next job's folder is another one, and the sweep below takes old ones.
        }
      }
    },
  };
}

/** Removes job folders a stopped provider left behind. Called when the desk starts, before any job runs. */
export function clearCommandWork(workRoot: string): void {
  let entries: string[];
  try {
    entries = readdirSync(workRoot);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith("job-")) continue;
    try {
      rmSync(join(workRoot, name), { recursive: true, force: true });
    } catch {
      // Tried again at the next start.
    }
  }
}
