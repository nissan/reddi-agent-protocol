/**
 * The control: a server that speaks standard x402 version 2 and MPP, made with
 * the Solana pay kit exactly as its README shows. It runs in a worker thread so
 * its own outgoing requests are not mistaken for the client's. It can settle
 * nothing here (its RPC endpoint is a closed local port); it exists to show
 * that the harness can tell a client that understands an offer from one that
 * does not.
 */
import { parentPort } from "node:worker_threads";
import type { AddressInfo } from "node:net";
import { createPayKit, usd } from "@solana/pay-kit";
import { serve } from "@redditech/provider-kit";

const pay = await createPayKit({
  network: "devnet",
  accept: ["x402", "mpp"],
  rpcUrl: "http://127.0.0.1:9",
  pricing: { call: usd("0.01") },
  // Binds challenges of this throwaway server only. Not a secret.
  mpp: { challengeBindingSecret: "standard-clients-harness-control-server" },
});
const gated = pay.fetch("call", async () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }));
const server = serve(gated, "http://127.0.0.1:0");
server.listen(0, "127.0.0.1", () => parentPort!.postMessage({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
parentPort!.on("message", (message) => {
  if (message === "close") server.close(() => process.exit(0));
});
