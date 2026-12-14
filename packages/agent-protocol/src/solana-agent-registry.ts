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
import { ADL_V03_API_VERSION, providerTermsFromAdl, type AdlDocument, type AdlNetwork } from "./adl.js";

export const AGENT_REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
/** Where a RAP provider serves its registration file. */
export const AGENT_REGISTRATION_PATH = "/.well-known/agent-registration.json";

/** Service names a RAP provider's registration file uses. */
export const AGENT_REGISTRATION_SERVICES = Object.freeze({
  /** The provider's page in the RAP app. */
  listing: "web",
  /** The provider's ADL v0.3 document. */
  adl: "RAP-ADL",
  /** The paid endpoint buyers call. */
  provider: "RAP-provider",
  /** The wallet that is paid, as a CAIP-10 account. */
  wallet: "agentWallet",
  /** The provider's A2A agent card, when its ADL names one. */
  a2a: "A2A",
  /** The provider's MCP endpoint, when its ADL names one. */
  mcp: "MCP",
});

/**
 * The registry program per network, as `8004-solana` 0.8.5 ships it, and the
 * network's CAIP-2 chain id. The provider kit tests that these equal the SDK's.
 */
export const SOLANA_AGENT_REGISTRY: Readonly<Record<AdlNetwork, { chain: string; program: string }>> = Object.freeze({
  "solana-mainnet-beta": Object.freeze({ chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", program: "8oo4dC4JvBLwy5tGgiH3WwK4B9PWxL9Z4XjA2jzkQMbQ" }),
  "solana-devnet": Object.freeze({ chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", program: "8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C" }),
});

/**
 * The agent registries on Solana a RAP provider can be listed in. Both read
 * the same registration-v1 file and name an agent by its Metaplex Core asset.
 * `8004-solana` is what solana.com/agent-registry shows; `metaplex` is the
 * Metaplex Agent Registry (MIP-014, repo metaplex-foundation/mpl-agent), whose
 * identity program has one address on mainnet and devnet. They are listings
 * only: RAP's own registry stays the source of truth, and a provider can drop
 * or add one without touching the other.
 */
export const SOLANA_AGENT_REGISTRIES = Object.freeze({
  "8004-solana": Object.freeze({
    label: "Solana Agent Registry",
    programs: Object.freeze({ "solana-mainnet-beta": SOLANA_AGENT_REGISTRY["solana-mainnet-beta"].program, "solana-devnet": SOLANA_AGENT_REGISTRY["solana-devnet"].program }) as Readonly<Record<AdlNetwork, string>>,
  }),
  metaplex: Object.freeze({
    label: "Metaplex Agent Registry",
    programs: Object.freeze({ "solana-mainnet-beta": "1DREGFgysWYxLnRnKQnwrxnJQeSMk2HmGaC6whw2B2p", "solana-devnet": "1DREGFgysWYxLnRnKQnwrxnJQeSMk2HmGaC6whw2B2p" }) as Readonly<Record<AdlNetwork, string>>,
  }),
});
export type SolanaAgentRegistryName = keyof typeof SOLANA_AGENT_REGISTRIES;
/** The registry the functions here mean when none is named: the one #1353 shipped with. */
export const DEFAULT_SOLANA_AGENT_REGISTRY: SolanaAgentRegistryName = "8004-solana";
/** The order registries appear in a registration file. */
export const SOLANA_AGENT_REGISTRY_NAMES = Object.freeze(Object.keys(SOLANA_AGENT_REGISTRIES)) as readonly SolanaAgentRegistryName[];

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

function knownRegistry(registry: SolanaAgentRegistryName): (typeof SOLANA_AGENT_REGISTRIES)[SolanaAgentRegistryName] {
  if (!Object.hasOwn(SOLANA_AGENT_REGISTRIES, registry)) throw new Error(`unknown agent registry "${String(registry)}"; known: ${SOLANA_AGENT_REGISTRY_NAMES.join(", ")}`);
  return SOLANA_AGENT_REGISTRIES[registry];
}

/** The registry id for a network: `solana:<genesis>:<program>`. Without a name it is the 8004-solana registry. */
export function agentRegistryId(network: AdlNetwork, registry: SolanaAgentRegistryName = DEFAULT_SOLANA_AGENT_REGISTRY): string {
  return `${SOLANA_AGENT_REGISTRY[network].chain}:${knownRegistry(registry).programs[network]}`;
}

/** Which known registry an `agentRegistry` id names, on either network; undefined for an id this package does not know. */
export function agentRegistryName(agentRegistry: string): SolanaAgentRegistryName | undefined {
  return SOLANA_AGENT_REGISTRY_NAMES.find((name) => (Object.keys(SOLANA_AGENT_REGISTRY) as AdlNetwork[]).some((network) => agentRegistryId(network, name) === agentRegistry));
}

/**
 * Registrations in the order a file lists them: known registries first, in
 * `SOLANA_AGENT_REGISTRY_NAMES` order, then any other. Entries of one registry
 * keep the order the ADL gave them, so an ADL that names one registry reads
 * exactly as before.
 */
export function sortAgentRegistrations(registrations: readonly AgentRegistration[]): AgentRegistration[] {
  const rank = (r: AgentRegistration): number => {
    const name = agentRegistryName(r.agentRegistry);
    return name === undefined ? SOLANA_AGENT_REGISTRY_NAMES.length : SOLANA_AGENT_REGISTRY_NAMES.indexOf(name);
  };
  return registrations.map((r, index) => ({ r, index })).sort((a, b) => rank(a.r) - rank(b.r) || a.index - b.index).map(({ r }) => ({ agentId: r.agentId, agentRegistry: r.agentRegistry }));
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The registry entries an ADL names under `extensions.identity.registrations`; malformed entries are left out. */
export function adlAgentRegistrations(doc: AdlDocument): AgentRegistration[] {
  const identity = isObj(doc.extensions) && isObj(doc.extensions.identity) ? doc.extensions.identity : {};
  const list = Array.isArray(identity.registrations) ? identity.registrations : [];
  return list.filter((r): r is AgentRegistration => isObj(r) && typeof r.agentId === "string" && BASE58.test(r.agentId) && typeof r.agentRegistry === "string");
}

/**
 * A copy of the ADL that names `asset` on the network's registry (8004-solana
 * unless `registry` names another). The input is not changed. Naming an asset
 * that is already listed changes nothing, and entries for other registries stay.
 */
export function withAdlAgentRegistration(doc: AdlDocument, network: AdlNetwork, asset: string, registry: SolanaAgentRegistryName = DEFAULT_SOLANA_AGENT_REGISTRY): AdlDocument {
  if (!BASE58.test(asset)) throw new Error("the registry asset must be a Solana address");
  const entry: AgentRegistration = { agentId: asset, agentRegistry: agentRegistryId(network, registry) };
  const copy = structuredClone(doc) as AdlDocument;
  const extensions = isObj(copy.extensions) ? copy.extensions : (copy.extensions = {});
  const identity = isObj(extensions.identity) ? extensions.identity : (extensions.identity = {});
  const existing = adlAgentRegistrations(copy);
  if (!existing.some((r) => r.agentId === entry.agentId && r.agentRegistry === entry.agentRegistry)) existing.push(entry);
  identity.registrations = existing;
  return copy;
}

export interface AdlAgentService {
  /** An https URL. */
  endpoint: string;
  /** The protocol version the provider states, when it states one. */
  version?: string;
}

function adlAgentService(doc: AdlDocument, key: "a2a" | "mcp", urlField: "agentCard" | "endpoint"): AdlAgentService | undefined {
  const identity = isObj(doc.extensions) && isObj(doc.extensions.identity) ? doc.extensions.identity : {};
  const stated = identity[key];
  if (!isObj(stated)) return undefined;
  const endpoint = stated[urlField];
  if (typeof endpoint !== "string" || !httpsUrl(endpoint)) return undefined;
  const version = typeof stated.version === "string" && stated.version.trim() ? stated.version.trim() : undefined;
  return { endpoint, ...(version ? { version } : {}) };
}

/**
 * The A2A agent card an ADL names under `extensions.identity.a2a`
 * (`{ agentCard, version? }`), or undefined. Only an https URL counts; nothing
 * is guessed from the provider's address.
 */
export function adlA2aAgentCard(doc: AdlDocument): AdlAgentService | undefined {
  return adlAgentService(doc, "a2a", "agentCard");
}

/** The MCP endpoint an ADL names under `extensions.identity.mcp` (`{ endpoint, version? }`), or undefined. */
export function adlMcpEndpoint(doc: AdlDocument): AdlAgentService | undefined {
  return adlAgentService(doc, "mcp", "endpoint");
}

function httpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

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
export function buildAgentRegistrationFile(doc: AdlDocument, options: AgentRegistrationFileOptions): { ok: true; file: AgentRegistrationFile } | { ok: false; problems: string[] } {
  const read = providerTermsFromAdl(doc);
  if (!read.ok) return { ok: false, problems: read.problems };
  const { terms } = read;
  const problems: string[] = [];
  if (terms.mode !== "live") problems.push("the ADL is not live (extensions.x402.mode must be live)");
  if (!httpsUrl(terms.endpointUrl)) problems.push("the ADL has no https endpoint (extensions.identity.endpoint)");
  if (!httpsUrl(options.adlUrl)) problems.push("adlUrl must be an https URL");
  if (!httpsUrl(options.listingUrl)) problems.push("listingUrl must be an https URL");
  if (options.image !== undefined && !httpsUrl(options.image)) problems.push("image must be an https URL");
  if (problems.length) return { ok: false, problems };
  const registrations = sortAgentRegistrations(adlAgentRegistrations(doc));
  const a2a = adlA2aAgentCard(doc);
  const mcp = adlMcpEndpoint(doc);
  const name = (options.displayName?.trim() || terms.name).replace(/\s+/g, " ");
  return {
    ok: true,
    file: {
      type: AGENT_REGISTRATION_TYPE,
      name,
      description: terms.description,
      ...(options.image ? { image: options.image } : {}),
      services: [
        { name: AGENT_REGISTRATION_SERVICES.listing, endpoint: options.listingUrl },
        { name: AGENT_REGISTRATION_SERVICES.adl, endpoint: options.adlUrl, version: ADL_V03_API_VERSION },
        { name: AGENT_REGISTRATION_SERVICES.provider, endpoint: terms.endpointUrl! },
        { name: AGENT_REGISTRATION_SERVICES.wallet, endpoint: `${SOLANA_AGENT_REGISTRY[terms.network].chain}:${terms.payTo}` },
        ...(a2a ? [{ name: AGENT_REGISTRATION_SERVICES.a2a, ...a2a }] : []),
        ...(mcp ? [{ name: AGENT_REGISTRATION_SERVICES.mcp, ...mcp }] : []),
      ],
      x402Support: true,
      active: true,
      ...(registrations.length ? { registrations } : {}),
      supportedTrust: ["reputation", "crypto-economic"],
    },
  };
}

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
export function checkAgentRegistryLink(doc: AdlDocument, record: AgentRegistryRecord): AgentRegistryLink {
  const read = providerTermsFromAdl(doc);
  if (!read.ok) return { linked: false, problems: [`the ADL is not a valid provider ADL: ${read.problems.join("; ")}`] };
  const { terms } = read;
  const problems: string[] = [];
  if (terms.network !== record.network) problems.push(`network: the ADL pays on ${terms.network} but the registry record is on ${record.network}`);
  const registry = agentRegistryId(record.network, record.registry ?? DEFAULT_SOLANA_AGENT_REGISTRY);
  if (!adlAgentRegistrations(doc).some((r) => r.agentId === record.asset && r.agentRegistry === registry)) {
    problems.push(`ADL side: extensions.identity.registrations does not name ${record.asset} on ${registry}`);
  }
  if ((record.registry ?? DEFAULT_SOLANA_AGENT_REGISTRY) === "metaplex") {
    if (record.identity !== true) problems.push(`registry side: ${record.asset} has no Metaplex agent identity`);
    for (const [label, value] of [["owner", record.owner], ["update authority", record.updateAuthority]] as const) {
      if (!value) problems.push(`registry side: ${record.asset} has no ${label}; it must be the ADL payTo ${terms.payTo}`);
      else if (value !== terms.payTo) problems.push(`registry side: ${record.asset} has ${label} ${value}, not the ADL payTo ${terms.payTo}`);
    }
  } else if (!record.agentWallet) problems.push(`registry side: ${record.asset} has no agent wallet; it must be the ADL payTo ${terms.payTo}`);
  else if (record.agentWallet !== terms.payTo) problems.push(`registry side: ${record.asset} has agent wallet ${record.agentWallet}, not the ADL payTo ${terms.payTo}`);
  return { linked: problems.length === 0, problems };
}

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
export function checkAgentRegistryLinks(doc: AdlDocument, records: readonly AgentRegistryRecord[]): AgentRegistryLinkReport[] {
  const idOf = (record: AgentRegistryRecord): string => agentRegistryId(record.network, record.registry ?? DEFAULT_SOLANA_AGENT_REGISTRY);
  const named = sortAgentRegistrations(adlAgentRegistrations(doc));
  const unnamed = records.filter((record) => !named.some((r) => r.agentId === record.asset && r.agentRegistry === idOf(record))).map((record) => ({ agentId: record.asset, agentRegistry: idOf(record) }));
  return sortAgentRegistrations([...named, ...unnamed]).map((entry) => {
    const registry = agentRegistryName(entry.agentRegistry);
    const record = records.find((r) => r.asset === entry.agentId && idOf(r) === entry.agentRegistry);
    const link: AgentRegistryLink = record
      ? checkAgentRegistryLink(doc, record)
      : { linked: false, problems: [`registry side: no record was read for ${entry.agentId} on ${entry.agentRegistry}`] };
    return { ...(registry ? { registry } : {}), agentRegistry: entry.agentRegistry, asset: entry.agentId, ...link };
  });
}
