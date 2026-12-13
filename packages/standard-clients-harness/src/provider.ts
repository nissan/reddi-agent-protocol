/**
 * A provider kit provider on this machine, for the offline run: the kit's own
 * handler and mock model, served over real HTTP, on top of the kit's test
 * chain (no RPC, no keys that hold anything). Every instruction the provider
 * would have sent to a chain is kept in `chain.sent`, so "no funds moved" is
 * checked, not assumed.
 */
import { createPrivateKey, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { MemoryNonceReplayStore } from "@redditech/x402-solana";
import { createMockUpstream, createProviderHandler, serve } from "@redditech/provider-kit";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Keypair } from "@solana/web3.js";
import type { ProviderChain, ProviderConfig } from "@redditech/provider-kit";

/**
 * The kit's own test fixtures. They are built with the kit (dist/tests) and are
 * not among its published files, so they are loaded from the kit's folder in
 * this repository.
 */
interface KitFixtures {
  config(): ProviderConfig;
  fakeChain(escrow: null): ProviderChain & { sent: unknown[]; signed: Map<string, unknown> };
  provider: Keypair;
}
async function kitFixtures(): Promise<KitFixtures> {
  const kitRoot = dirname(createRequire(import.meta.url).resolve("@redditech/provider-kit/package.json"));
  return (await import(pathToFileURL(join(kitRoot, "dist", "tests", "helpers.js")).href)) as KitFixtures;
}

export interface LocalProvider {
  origin: string;
  /** How many transactions the provider tried to send. */
  sentTransactions(): number;
  close(): Promise<void>;
}

export async function startLocalProvider(): Promise<LocalProvider> {
  const { config, fakeChain, provider } = await kitFixtures();
  const chain = fakeChain(null);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
  const handler = createProviderHandler(config(), {
    chain,
    upstream: createMockUpstream(),
    replayStore: new MemoryNonceReplayStore(),
    signMessage: (message: Uint8Array) => sign(null, message, key),
    log: () => {},
  });
  const server = serve(handler, "http://127.0.0.1:0");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    sentTransactions: () => chain.sent.length + chain.signed.size,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
