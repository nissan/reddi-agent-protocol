/**
 * The Metaplex Agent Registry (MIP-014, metaplex-foundation/mpl-agent) through
 * its client, `@metaplex-foundation/mpl-agent-registry`. The CLI only talks to
 * it through `MetaplexRegistryClient`, so tests replace the chain.
 *
 * Registering attaches an agent identity to a Metaplex Core asset, which takes
 * the asset's update authority. The asset the Solana Agent Registry minted is
 * controlled by that registry's own collection, so it cannot be reused (MPL
 * Core refuses with NoApprovals; #1468). The kit mints a second Core asset
 * that the provider wallet owns and controls, and registers it in the same
 * transaction. The provider wallet signs and pays.
 */
import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import { SOLANA_AGENT_REGISTRIES } from "@redditech/agent-protocol/solana-agent-registry";
import type { ProviderConfig } from "./config.js";

/** What the chain holds for one Metaplex Core asset and its agent identity. */
export interface MetaplexAgent {
  asset: string;
  owner: string;
  /** The asset's update authority when it is an address; null when it is a collection or none. */
  updateAuthority: string | null;
  /** Whether the agent identity account derived from the asset exists. */
  identity: boolean;
  /** The registration file URI on the asset's agent identity plugin; null without one. */
  uri: string | null;
}

export interface MetaplexRegistryClient {
  /** The asset at `asset`, or null when there is none. */
  load(asset: string): Promise<MetaplexAgent | null>;
  balanceLamports(address: string): Promise<bigint>;
  /** Mints a Core asset the signer owns and controls and registers it, in one transaction. */
  mintAndRegister(name: string, uri: string): Promise<{ asset: string; signature: string }>;
  /** Registers an existing asset the signer controls. */
  register(asset: string, uri: string): Promise<string>;
}

/**
 * What a registration may cost the provider wallet: about 0.0033 SOL measured
 * on devnet (asset rent 0.0027, identity rent 0.0006, fees), with room for a
 * longer name or URI and priority fees.
 */
export const METAPLEX_REGISTRY_MIN_LAMPORTS = 5_000_000n;

/** The real client, over the provider's RPC. Loads the Metaplex packages only when used. */
export async function createMetaplexRegistryClient(config: ProviderConfig, signer?: Keypair): Promise<MetaplexRegistryClient> {
  const [{ createUmi }, umiCore, { base58 }, { fromWeb3JsKeypair }, core, registry] = await Promise.all([
    import("@metaplex-foundation/umi-bundle-defaults"),
    import("@metaplex-foundation/umi"),
    import("@metaplex-foundation/umi/serializers"),
    import("@metaplex-foundation/umi-web3js-adapters"),
    import("@metaplex-foundation/mpl-core"),
    import("@metaplex-foundation/mpl-agent-registry"),
  ]);
  const expected = SOLANA_AGENT_REGISTRIES.metaplex.programs[config.network];
  const clientProgram = registry.MPL_AGENT_IDENTITY_PROGRAM_ID.toString();
  if (clientProgram !== expected) throw new Error(`@metaplex-foundation/mpl-agent-registry names program ${clientProgram}, but this kit expects ${expected}`);
  const umi = createUmi(config.rpcUrl, "confirmed").use(core.mplCore()).use(registry.mplAgentIdentity());
  if (signer) umi.use(umiCore.keypairIdentity(fromWeb3JsKeypair(signer)));
  const connection = new Connection(config.rpcUrl, "confirmed");
  const send = async (builder: ReturnType<typeof umiCore.transactionBuilder>): Promise<string> => {
    const result = await builder.sendAndConfirm(umi, { confirm: { commitment: "confirmed" } });
    if (result.result.value.err) throw new Error("the registry transaction failed");
    return base58.deserialize(result.signature)[0];
  };
  return {
    async load(asset) {
      const key = umiCore.publicKey(asset);
      const found = await core.fetchAsset(umi, key).catch((error: unknown) => {
        if (error instanceof Error && /AccountNotFound|not found|does not exist/i.test(`${error.name} ${error.message}`)) return null;
        throw error;
      });
      if (!found) return null;
      const identityAccount = await umi.rpc.getAccount(registry.findAgentIdentityV1Pda(umi, { asset: key })[0]);
      const plugin = (found as { agentIdentities?: { uri?: string }[] }).agentIdentities?.[0];
      return {
        asset,
        owner: found.owner.toString(),
        updateAuthority: found.updateAuthority.type === "Address" && found.updateAuthority.address ? found.updateAuthority.address.toString() : null,
        identity: identityAccount.exists,
        uri: plugin?.uri ?? null,
      };
    },
    async balanceLamports(address) {
      return BigInt(await connection.getBalance(new PublicKey(address), "confirmed"));
    },
    async mintAndRegister(name, uri) {
      if (!signer) throw new Error("no signer");
      const asset = umiCore.generateSigner(umi);
      const builder = umiCore
        .transactionBuilder()
        .add(core.create(umi, { asset, name, uri }))
        .add(registry.registerIdentityV1(umi, { asset: asset.publicKey, agentRegistrationUri: uri }));
      return { asset: asset.publicKey.toString(), signature: await send(builder) };
    },
    async register(asset, uri) {
      if (!signer) throw new Error("no signer");
      return send(umiCore.transactionBuilder().add(registry.registerIdentityV1(umi, { asset: umiCore.publicKey(asset), agentRegistrationUri: uri })));
    },
  };
}
