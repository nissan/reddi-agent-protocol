import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { MPL_AGENT_IDENTITY_PROGRAM_ID } from "@metaplex-foundation/mpl-agent-registry";
import { SOLANA_AGENT_REGISTRIES, adlAgentRegistrations, agentRegistryId } from "@redditech/agent-protocol/solana-agent-registry";
import { runCli } from "../src/cli.js";
import { providerAdl, providerAgentRegistration } from "../src/adl.js";
import type { MetaplexAgent, MetaplexRegistryClient } from "../src/metaplex-registry.js";
import type { ListingFetch } from "../src/listing.js";
import { config, configFile, fakeChain, provider } from "./helpers.js";

const wallet = provider.publicKey.toBase58();
const PUBLIC = "https://provider.example.org";
const URI = `${PUBLIC}/.well-known/agent-registration.json`;
const ASSET = Keypair.generate().publicKey.toBase58();
const OLD_8004 = Keypair.generate().publicKey.toBase58();
const STRANGER = Keypair.generate().publicKey.toBase58();
const file = (overrides = {}) => configFile({ publicUrl: PUBLIC, listing: { appUrl: "https://app.example.org" }, ...overrides });

class FakeMetaplex implements MetaplexRegistryClient {
  assets = new Map<string, MetaplexAgent>();
  balance = 50_000_000n;
  /** What one mint-and-register costs, taken from the balance. */
  cost = 3_299_625n;
  calls: string[] = [];
  fail = false;
  async load(asset: string) { return this.assets.get(asset) ?? null; }
  async balanceLamports() { return this.balance; }
  async mintAndRegister(name: string, uri: string) {
    this.calls.push(`mint+register ${name} ${uri}`);
    if (this.fail) throw new Error("no");
    this.assets.set(ASSET, { asset: ASSET, owner: wallet, updateAuthority: wallet, identity: true, uri });
    this.balance -= this.cost;
    return { asset: ASSET, signature: "sig-mint" };
  }
  async register(asset: string, uri: string) {
    this.calls.push(`register ${asset}`);
    const a = this.assets.get(asset)!;
    a.identity = true;
    a.uri = uri;
    this.balance -= 607_400n;
    return "sig-register";
  }
}

function servingFetch(served: () => unknown): ListingFetch {
  return async (url) => (url === URI ? { ok: true, status: 200, json: async () => served() } : { ok: false, status: 404, json: async () => ({}) });
}

function setup(fileValue = file(), key: Keypair = provider) {
  const dir = mkdtempSync(join(tmpdir(), "rap-metaplex-"));
  const path = join(dir, "provider.json");
  const keypairPath = join(dir, "key.json");
  writeFileSync(keypairPath, JSON.stringify([...key.secretKey]), { mode: 0o600 });
  writeFileSync(path, JSON.stringify({ ...fileValue, keypairPath }));
  const registry = new FakeMetaplex();
  let started = 0;
  const out: string[] = [];
  const err: string[] = [];
  const current = () => {
    const made = providerAgentRegistration(config(JSON.parse(readFileSync(path, "utf8"))));
    assert.ok(made.ok);
    return made.file;
  };
  const run = (args: string[], fetchImpl: ListingFetch = servingFetch(current)) =>
    runCli(["agent-registry", ...args, "--registry", "metaplex", "--config", path], {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      env: {},
      chain: () => fakeChain(null),
      fetchImpl,
      metaplexRegistry: async () => { started += 1; return registry; },
      agentRegistry: async () => { throw new Error("the 8004-solana client must not start for --registry metaplex"); },
    });
  return { path, registry, out, err, run, saved: () => JSON.parse(readFileSync(path, "utf8")), started: () => started };
}

test("the kit's Metaplex program is the one the client ships, on both networks", () => {
  assert.equal(SOLANA_AGENT_REGISTRIES.metaplex.programs["solana-devnet"], MPL_AGENT_IDENTITY_PROGRAM_ID.toString());
  assert.equal(SOLANA_AGENT_REGISTRIES.metaplex.programs["solana-mainnet-beta"], MPL_AGENT_IDENTITY_PROGRAM_ID.toString());
});

test("the config takes the Metaplex asset from the file or RAP_METAPLEX_AGENT_ASSET, and the ADL names both registries", () => {
  const both = config(file({ solanaAgentRegistry: { asset: OLD_8004, metaplexAsset: ASSET } }));
  assert.deepEqual(adlAgentRegistrations(providerAdl(both)), [
    { agentId: OLD_8004, agentRegistry: agentRegistryId("solana-devnet") },
    { agentId: ASSET, agentRegistry: agentRegistryId("solana-devnet", "metaplex") },
  ]);
  const made = providerAgentRegistration(both);
  assert.ok(made.ok);
  assert.equal(made.file.registrations?.length, 2);
  assert.equal(config(file(), { RAP_METAPLEX_AGENT_ASSET: ASSET }).solanaAgentRegistry.metaplexAsset, ASSET);
  assert.throws(() => config(file({ solanaAgentRegistry: { metaplexAsset: "nope" } })), /solanaAgentRegistry.metaplexAsset/);
});

test("RAP-MPLX-KIT-S1: register mints one asset this wallet controls, registers it, records it and prints the SOL spent", async () => {
  const t = setup(file({ solanaAgentRegistry: { asset: OLD_8004 } }));
  assert.equal(await t.run(["register"]), 0, t.err.join("\n"));
  assert.equal(t.registry.calls.length, 1);
  assert.match(t.registry.calls[0], new RegExp(`^mint\\+register .* ${URI.replace(/[.]/g, "\\.")}$`));
  assert.equal(t.saved().solanaAgentRegistry.metaplexAsset, ASSET);
  assert.equal(t.saved().solanaAgentRegistry.asset, OLD_8004, "the Solana Agent Registry asset stays");
  assert.match(t.out.join("\n"), /It cost 0\.0033 SOL\./);
  t.out.length = 0;
  assert.equal(await t.run(["status"]), 0, t.out.join("\n"));
  assert.match(t.out.join("\n"), /Metaplex Agent Registry: linked/);
});

test("RAP-MPLX-KIT-S2: run again, nothing new is created and the command says so", async () => {
  const t = setup();
  assert.equal(await t.run(["register"]), 0);
  assert.equal(await t.run(["register"]), 0);
  assert.equal(await t.run(["update"]), 0);
  assert.equal(t.registry.calls.length, 1, "nothing sent twice");
  assert.match(t.out.at(-1)!, /Already on the Metaplex Agent Registry .* Nothing was sent/);
});

test("RAP-MPLX-KIT-S3: a key that is not the ADL payTo is refused before anything is sent", async () => {
  const t = setup(file(), Keypair.generate());
  assert.equal(await t.run(["register"]), 1);
  assert.equal(t.started(), 0);
  assert.deepEqual(t.registry.calls, []);
  assert.match(t.err.join("\n"), /cannot sign/);
});

test("RAP-MPLX-KIT-S4: on mainnet without --mainnet it refuses and prints the expected cost", async () => {
  const t = setup(file({ network: "solana-mainnet-beta", rpcUrl: "https://rpc.example.org" }));
  assert.equal(await t.run(["register"]), 1);
  assert.equal(t.started(), 0);
  assert.match(t.err.join("\n"), /about 0\.0033 SOL\)\. .*--mainnet to confirm\. Nothing was sent\./);
});

test("status is NOT linked when someone else controls the asset, and names it", async () => {
  const t = setup(file({ solanaAgentRegistry: { metaplexAsset: ASSET } }));
  t.registry.assets.set(ASSET, { asset: ASSET, owner: wallet, updateAuthority: STRANGER, identity: true, uri: URI });
  assert.equal(await t.run(["status"]), 1);
  assert.match(t.out.join("\n"), /NOT linked:\n  registry side: .* update authority .* not the ADL payTo/);
});

test("register refuses an asset someone else owns or controls, and sends nothing", async () => {
  const t = setup(file({ solanaAgentRegistry: { metaplexAsset: ASSET } }));
  t.registry.assets.set(ASSET, { asset: ASSET, owner: STRANGER, updateAuthority: STRANGER, identity: false, uri: null });
  assert.equal(await t.run(["register"]), 1);
  assert.match(t.err.join("\n"), /not owned and controlled by this wallet/);
  assert.deepEqual(t.registry.calls, []);
});

test("an asset this wallet controls but never registered is registered, not minted again", async () => {
  const t = setup(file({ solanaAgentRegistry: { metaplexAsset: ASSET } }));
  t.registry.assets.set(ASSET, { asset: ASSET, owner: wallet, updateAuthority: wallet, identity: false, uri: null });
  assert.equal(await t.run(["update"]), 0, t.err.join("\n"));
  assert.deepEqual(t.registry.calls, [`register ${ASSET}`]);
});

test("too little SOL, a stale served file, a dry run and a failed send each leave nothing recorded", async () => {
  const poor = setup();
  poor.registry.balance = 1_000_000n;
  assert.equal(await poor.run(["register"]), 1);
  assert.match(poor.err.join("\n"), /needs at least 0\.005 SOL .* holds 0\.001 SOL\. Nothing was sent\./);
  const stale = setup();
  assert.equal(await stale.run(["register"], servingFetch(() => ({ stale: true }))), 1);
  const dry = setup();
  assert.equal(await dry.run(["register", "--dry-run"]), 0);
  assert.match(dry.out.join("\n"), /"mintCoreAsset"/);
  const failing = setup();
  failing.registry.fail = true;
  assert.equal(await failing.run(["register"]), 1);
  assert.match(failing.err.join("\n"), /one transaction, so nothing is left half done/);
  for (const t of [poor, stale, dry, failing]) assert.equal(t.saved().solanaAgentRegistry, undefined);
  for (const t of [poor, stale, dry]) assert.deepEqual(t.registry.calls, []);
});

test("an unknown --registry is refused", async () => {
  const t = setup();
  const code = await runCli(["agent-registry", "register", "--registry", "sati", "--config", t.path], { out: () => {}, err: (m) => t.err.push(m), env: {} });
  assert.equal(code, 1);
  assert.match(t.err.join("\n"), /--registry must be 8004-solana or metaplex/);
});
