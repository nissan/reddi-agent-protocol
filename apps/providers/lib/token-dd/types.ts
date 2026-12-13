/**
 * Evidence contract for the token due-diligence providers, ported from Reddi-REDD
 * (src/evidence/types.ts). Every figure a brief reports resolves to one
 * Observation, which records where the value came from and when.
 */

/** How a field was present in the source's response. */
export type Coverage =
  | "present" // field present with a value
  | "null" // field present but explicitly null (for authorities: no authority)
  | "missing" // field or record absent from the response
  | "denied"; // the source refused, failed or timed out

export type SourceName = "jupiter" | "jupiter-tokens" | "dexscreener" | "solana-rpc";

export const SOURCE_LABEL: Record<SourceName, string> = {
  jupiter: "Jupiter Price API v3",
  "jupiter-tokens": "Jupiter Tokens API v2",
  dexscreener: "DexScreener",
  "solana-rpc": "Solana RPC",
};

export interface Source {
  name: SourceName;
  /** API path or RPC method, without host or credentials. */
  endpoint: string;
  /** JSON pointer to the field within the response body. */
  pointer: string;
  /** When this run retrieved the response (ISO 8601). */
  retrievedAt: string;
  /** SHA-256 of the response body as parsed. */
  snapshotDigest: string;
}

export type ObservationValue = number | string | boolean | null;

export interface Observation {
  id: string;
  chain: "solana";
  mint: string;
  poolAddress?: string;
  metric: string;
  unit: string;
  value: ObservationValue;
  coverage: Coverage;
  source: Source;
  derivation?: { formula: string; inputs: string[] };
  /** A caveat a reader must see alongside the value. */
  note?: string;
}

export type Role = "market" | "liquidity" | "safety";

export interface EvidencePack {
  role: Role;
  mint: string;
  observations: Observation[];
}

export interface Asset {
  mint: string;
  name: string;
  symbol: string;
}
