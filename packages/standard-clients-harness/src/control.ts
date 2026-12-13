import { Worker } from "node:worker_threads";

export interface ControlServer {
  origin: string;
  close(): Promise<void>;
}

/** Starts the standard x402 version 2 + MPP control server in a worker thread. */
export function startControlServer(): Promise<ControlServer> {
  // The pay kit warns on stderr that it uses its public demo signer; that is expected here.
  const worker = new Worker(new URL("./control-worker.js", import.meta.url), { stderr: true });
  return new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.once("message", (message: { origin: string }) =>
      resolve({
        origin: message.origin,
        close: () =>
          new Promise<void>((done) => {
            worker.once("exit", () => done());
            worker.postMessage("close");
          }),
      }),
    );
  });
}
