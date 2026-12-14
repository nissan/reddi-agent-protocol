/**
 * The Solana Agent Registry (solana.com/agent-registry): ERC-8004 "Trustless
 * Agents" on Solana, run as the 8004-solana program. Each agent there is a
 * Metaplex Core asset whose URI points at an ERC-8004 registration-v1 file.
 *
 * This module links a Reddi Agent Protocol (RAP) provider to that registry
 * without trusting it: it makes the registration file from the provider's
 * ADL, records the registry asset in the ADL, and checks that the two point
 * at each other. A link holds only when the registry record's agent wallet is
 * the ADL's `payTo` AND the ADL names that asset, so a look-alike registration
 * by anyone else never links to a RAP listing.
 *
 * A provider can be listed in more than one registry (`SOLANA_AGENT_REGISTRIES`):
 * the one file lists every registration, and the link is checked registry by
 * registry.
 *
 * Pure functions over local documents: no RPC, no signing, no network. RAP's
 * own on-chain registry stays the source of truth, and nothing here reads a
 * registry score into RAP trust or routing.
 */
import { type AdlDocument, type AdlNetwork } from "./adl.js";
export declare const AGENT_REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
/** Where a RAP provider serves its registration file. */
export declare const AGENT_REGISTRATION_PATH = "/.well-known/agent-registration.json";
/** Service names a RAP provider's registration file uses. */
export declare const AGENT_REGISTRATION_SERVICES: Readonly<{
    /** The provider's page in the RAP app. */
    listing: "web";
    /** The provider's ADL v0.3 document. */
    adl: "RAP-ADL";
    /** The paid endpoint buyers call. */
    provider: "RAP-provider";
    /** The wallet that is paid, as a CAIP-10 account. */
    wallet: "agentWallet";
    /** The provider's A2A agent card, when its ADL names one. */
    a2a: "A2A";
    /** The provider's MCP endpoint, when its ADL names one. */
    mcp: "MCP";
}>;
/**
 * The registry program per network, as `8004-solana` 0.8.5 ships it, and the
 * network's CAIP-2 chain id. The provider kit tests that these equal the SDK's.
 */
export declare const SOLANA_AGENT_REGISTRY: Readonly<Record<AdlNetwork, {
    chain: string;
    program: string;
}>>;
/**
 * The agent registries on Solana a RAP provider can be listed in. Both read
 * the same registration-v1 file and name an agent by its Metaplex Core asset.
 * `8004-solana` is what solana.com/agent-registry shows; `metaplex` is the
 * Metaplex Agent Registry (MIP-014, repo metaplex-foundation/mpl-agent), whose
 * identity program has one address on mainnet and devnet. They are listings
 * only: RAP's own registry stays the source of truth, and a provider can drop
 * or add one without touching the other.
 */
export declare const SOLANA_AGENT_REGISTRIES: Readonly<{
    "8004-solana": Readonly<{
        label: "Solana Agent Registry";
        programs: Readonly<Record<AdlNetwork, string>>;
    }>;
    metaplex: Readonly<{
        label: "Metaplex Agent Registry";
        programs: Readonly<Record<AdlNetwork, string>>;
    }>;
}>;
export type SolanaAgentRegistryName = keyof typeof SOLANA_AGENT_REGISTRIES;
/** The registry the functions here mean when none is named: the one #1353 shipped with. */
export declare const DEFAULT_SOLANA_AGENT_REGISTRY: SolanaAgentRegistryName;
/** The order registries appear in a registration file. */
export declare const SOLANA_AGENT_REGISTRY_NAMES: readonly SolanaAgentRegistryName[];
/** One entry of an ERC-8004 `registrations` list. On Solana the agent id is the asset address. */
export interface AgentRegistration {
    agentId: string;
    /** `{namespace}:{chainId}:{identityRegistry}`, e.g. `solana:5eykt4…:8oo4dC4J…`. */
    agentRegistry: string;
}
export interface AgentRegistrationService {
    name: string;
    endpoint: string;
    version?: string;
}
/** An ERC-8004 registration-v1 file. */
export interface AgentRegistrationFile {
    type: typeof AGENT_REGISTRATION_TYPE;
    name: string;
    description: string;
    image?: string;
    services: AgentRegistrationService[];
    x402Support: boolean;
    active: boolean;
    registrations?: AgentRegistration[];
    supportedTrust: string[];
}
/** The registry id for a network: `solana:<genesis>:<program>`. Without a name it is the 8004-solana registry. */
export declare function agentRegistryId(network: AdlNetwork, registry?: SolanaAgentRegistryName): string;
/** Which known registry an `agentRegistry` id names, on either network; undefined for an id this package does not know. */
export declare function agentRegistryName(agentRegistry: string): SolanaAgentRegistryName | undefined;
/**
 * Registrations in the order a file lists them: known registries first, in
 * `SOLANA_AGENT_REGISTRY_NAMES` order, then any other. Entries of one registry
 * keep the order the ADL gave them, so an ADL that names one registry reads
 * exactly as before.
 */
export declare function sortAgentRegistrations(registrations: readonly AgentRegistration[]): AgentRegistration[];
/** The registry entries an ADL names under `extensions.identity.registrations`; malformed entries are left out. */
export declare function adlAgentRegistrations(doc: AdlDocument): AgentRegistration[];
/**
 * A copy of the ADL that names `asset` on the network's registry (8004-solana
 * unless `registry` names another). The input is not changed. Naming an asset
 * that is already listed changes nothing, and entries for other registries stay.
 */
export declare function withAdlAgentRegistration(doc: AdlDocument, network: AdlNetwork, asset: string, registry?: SolanaAgentRegistryName): AdlDocument;
export interface AdlAgentService {
    /** An https URL. */
    endpoint: string;
    /** The protocol version the provider states, when it states one. */
    version?: string;
}
/**
 * The A2A agent card an ADL names under `extensions.identity.a2a`
 * (`{ agentCard, version? }`), or undefined. Only an https URL counts; nothing
 * is guessed from the provider's address.
 */
export declare function adlA2aAgentCard(doc: AdlDocument): AdlAgentService | undefined;
/** The MCP endpoint an ADL names under `extensions.identity.mcp` (`{ endpoint, version? }`), or undefined. */
export declare function adlMcpEndpoint(doc: AdlDocument): AdlAgentService | undefined;
export interface AgentRegistrationFileOptions {
    /** Where the ADL is served, normally `<publicUrl>/.well-known/adl.yaml`. */
    adlUrl: string;
    /** The provider's page in the RAP app. */
    listingUrl: string;
    /** The name people see. Defaults to the ADL's `metadata.name`. */
    displayName?: string;
    /** An image URL. */
    image?: string;
}
/**
 * The registration file for a live RAP provider, made from its ADL. Refuses
 * an ADL that does not pass Level 3, is not live, or has no https endpoint.
 */
export declare function buildAgentRegistrationFile(doc: AdlDocument, options: AgentRegistrationFileOptions): {
    ok: true;
    file: AgentRegistrationFile;
} | {
    ok: false;
    problems: string[];
};
/** What the registry holds for one agent, read by the caller. */
export interface AgentRegistryRecord {
    /** The agent's asset address. */
    asset: string;
    /** The network the record was read on. */
    network: AdlNetwork;
    /** The registry the record was read from. 8004-solana when left out. */
    registry?: SolanaAgentRegistryName;
    /** The record's agent wallet; null or undefined when none is set. 8004-solana only. */
    agentWallet?: string | null;
    /**
     * Metaplex only: whether the agent identity account derived from the asset
     * exists, and the asset's owner and update authority. The Metaplex registry
     * has no agent wallet, so the link holds when both are the ADL's `payTo`:
     * nobody else can then move the asset or change its identity record.
     */
    identity?: boolean;
    owner?: string | null;
    updateAuthority?: string | null;
}
export interface AgentRegistryLink {
    linked: boolean;
    /** Each side that is missing or wrong; empty when linked. */
    problems: string[];
}
/**
 * Whether a provider's ADL and a registry record point at each other: the
 * ADL pays on the record's network, names the asset on that network's
 * registry, and the registry side belongs to the ADL's `payTo`. On
 * 8004-solana that is the record's agent wallet. On Metaplex it is the agent
 * identity account existing, with the asset's owner and update authority both
 * the `payTo`. (Whether the record points at the provider's own registration
 * file is for the caller, which knows where that file is served.)
 */
export declare function checkAgentRegistryLink(doc: AdlDocument, record: AgentRegistryRecord): AgentRegistryLink;
export interface AgentRegistryLinkReport extends AgentRegistryLink {
    /** The registry this line is about; undefined for an ADL entry on a registry this package does not know. */
    registry?: SolanaAgentRegistryName;
    /** The entry's `agentRegistry` id. */
    agentRegistry: string;
    asset: string;
}
/**
 * The link, registry by registry: one line for each registration the ADL
 * names and for each record given, in file order. Each line stands alone, so
 * a registry whose side is wrong reads "not linked" while the others still
 * read linked. An ADL entry with no record given is not linked: nobody read
 * the registry for it.
 */
export declare function checkAgentRegistryLinks(doc: AdlDocument, records: readonly AgentRegistryRecord[]): AgentRegistryLinkReport[];
