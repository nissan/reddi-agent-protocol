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
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { keypairSchemeSigner, type RapEscrowSchemeConnection, type RapEscrowSchemeSigner } from "@redditech/x402-solana";
import type { ProviderChain, ProviderConfig } from "@redditech/provider-kit";

/**
 * The kit's own test fixtures. They are built with the kit (dist/tests) and are
 * not among its published files, so they are loaded from the kit's folder in
 * this repository.
 */
interface FixtureAccount { owner: PublicKey; data: Uint8Array; lamports: bigint; executable: boolean }
interface KitFixtures {
  config(): ProviderConfig;
  fakeChain(escrow: null): ProviderChain & { sent: unknown[]; signed: Map<string, unknown>; accounts: Map<string, FixtureAccount>; genesis: string; landedMax?: bigint };
  provider: Keypair;
  PROGRAM: PublicKey;
  escrowBytes(fields: { amount: bigint }): Uint8Array;
  tokenAccount(owner: PublicKey): FixtureAccount;
  ata(owner: PublicKey): PublicKey;
}
async function kitFixtures(): Promise<KitFixtures> {
  const kitRoot = dirname(createRequire(import.meta.url).resolve("@redditech/provider-kit/package.json"));
  return (await import(pathToFileURL(join(kitRoot, "dist", "tests", "helpers.js")).href)) as KitFixtures;
}

export interface LocalProvider {
  origin: string;
  /** Transactions the provider signed, and those it sent to its (in-process, test) chain. */
  transactions(): { signed: number; sent: number };
  /**
   * A buyer on the provider's test chain, for RAP's escrow scheme: a new
   * keypair that holds nothing, and a connection whose only effect is that a
   * lock it "sends" appears as an escrow account in the provider's test chain.
   * No RPC endpoint is involved.
   */
  buyer(): { connection: RapEscrowSchemeConnection; signer: RapEscrowSchemeSigner; address: string };
  close(): Promise<void>;
}

export async function startLocalProvider(): Promise<LocalProvider> {
  const fixtures = await kitFixtures();
  const { config, fakeChain, provider } = fixtures;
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
    transactions: () => ({ signed: chain.signed.size, sent: chain.sent.length }),
    buyer: () => {
      const keypair = Keypair.generate();
      const connection: RapEscrowSchemeConnection = {
        getGenesisHash: async () => chain.genesis,
        getAccountInfo: async (address) => chain.accounts.get(address.toBase58()) ?? null,
        getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
        sendRawTransaction: async (raw) => {
          // What the escrow program would do with the lock: create the escrow account it names, holding the amount.
          const lock = Transaction.from(raw).instructions[0];
          if (!lock || !lock.programId.equals(fixtures.PROGRAM)) throw new Error("not a lock for the escrow program");
          const [escrow, , payer, , , source] = lock.keys.map((key) => key.pubkey);
          const amount = lock.data.readBigUInt64LE(8);
          const data = Buffer.from(fixtures.escrowBytes({ amount }));
          payer.toBuffer().copy(data, 8);
          source.toBuffer().copy(data, 104);
          lock.data.subarray(16, 32).copy(data, 176);
          chain.accounts.set(escrow.toBase58(), { owner: fixtures.PROGRAM, data, lamports: 2_000_000n, executable: false });
          chain.accounts.set(fixtures.ata(payer).toBase58(), fixtures.tokenAccount(payer));
          chain.landedMax = amount;
          return "4".repeat(88);
        },
        confirmTransaction: async () => ({ value: { err: null } }),
      };
      return { connection, signer: keypairSchemeSigner(keypair), address: keypair.publicKey.toBase58() };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
