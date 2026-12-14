/**
 * Builds the three evidence packs (market, liquidity, safety) for one Solana
 * mint from the keyless sources. Every figure is an Observation with its
 * source; a figure a source did not give is recorded as not available with the
 * reason, never inferred.
 */
import { SOURCE_LABEL, type Asset, type Coverage, type EvidencePack, type Observation, type ObservationValue, type Role } from "./types.ts";
import type { SourceResponse, TokenSources } from "./sources.ts";

const TOKEN_PROGRAMS: Record<string, string> = {
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "SPL Token",
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022",
};

/** How many pools the liquidity pack describes one by one. The rest count in the totals only. */
export const POOLS_DETAILED = 5;

/**
 * A pool whose price for this token is more than this factor away from Jupiter's price is set aside from
 * every pool figure. Fifth devnet run (14 Dec 2026): a JUP pool priced JUP near 988 USD against Jupiter's
 * 0.20 and reported the largest reserve, so the market cap read 3.28 trillion USD from it.
 */
export const POOL_PRICE_FACTOR = 2;

const ok = (r: SourceResponse) => r.status === 200 && r.body !== null && r.body !== undefined;
const why = (r: SourceResponse) => `${SOURCE_LABEL[r.source]} did not answer (${r.error ?? `HTTP ${r.status}`}).`;
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;
/** Upstream names are data: keep them short and free of control characters before they reach a model. */
const clean = (s: unknown, max = 40) => (typeof s === "string" ? s.replace(/[\u0000-\u001f"\\]/g, " ").trim().slice(0, max) : "");

interface DexPair {
  dexId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; symbol?: string; name?: string };
  quoteToken?: { address?: string; symbol?: string; name?: string };
  priceUsd?: unknown;
  priceNative?: unknown;
  txns?: { h24?: { buys?: unknown; sells?: unknown } };
  volume?: { h24?: unknown };
  priceChange?: { h24?: unknown };
  liquidity?: { usd?: unknown };
  fdv?: unknown;
  marketCap?: unknown;
}

interface JupiterTokenRow {
  id?: string;
  name?: unknown;
  symbol?: unknown;
  circSupply?: unknown;
  holderCount?: unknown;
  audit?: { topHoldersPercentage?: unknown } | null;
}

interface MintInfo {
  program: string;
  mintAuthority: string | null;
  freezeAuthority: string | null;
}

export type MintLookup = { state: "mint"; info: MintInfo } | { state: "not_found" } | { state: "not_a_mint" } | { state: "unknown"; reason: string };

/** What the mint account says. "unknown" when the RPC gave no answer: that is not proof the mint is absent. */
export function readMint(r: SourceResponse): MintLookup {
  if (!ok(r)) return { state: "unknown", reason: why(r) };
  const result = (r.body as { result?: { value?: unknown } }).result;
  if (!result || !("value" in result)) return { state: "unknown", reason: "Solana RPC returned no account record." };
  const value = result.value as { owner?: unknown; data?: { parsed?: { type?: unknown; info?: { mintAuthority?: unknown; freezeAuthority?: unknown } } } } | null;
  if (value === null) return { state: "not_found" };
  const program = typeof value.owner === "string" ? TOKEN_PROGRAMS[value.owner] : undefined;
  const parsed = value.data?.parsed;
  if (!program || parsed?.type !== "mint" || !parsed.info) return { state: "not_a_mint" };
  const authority = (v: unknown) => (typeof v === "string" && v ? v : null);
  return { state: "mint", info: { program, mintAuthority: authority(parsed.info.mintAuthority), freezeAuthority: authority(parsed.info.freezeAuthority) } };
}

/** The pool's USD price for this token: priceUsd is the base token's, so on the quote side it is priceUsd / priceNative. */
function poolPriceOfToken(p: DexPair, side: "base" | "quote"): number | null {
  const usd = num(p.priceUsd);
  if (usd === null) return null;
  if (side === "base") return usd;
  const native = num(p.priceNative);
  return native === null || native <= 0 ? null : usd / native;
}

export interface Evidence {
  asset: Asset;
  mint: MintLookup;
  packs: Record<Role, EvidencePack>;
  /** True when no source returned anything about this mint. */
  empty: boolean;
}

class Pack {
  readonly observations: Observation[] = [];
  private readonly letter: string;
  private readonly mint: string;
  constructor(letter: string, mint: string) {
    this.letter = letter;
    this.mint = mint;
  }

  private push(o: Omit<Observation, "id" | "chain" | "mint">): Observation {
    const obs: Observation = { id: `${this.letter}${this.observations.length + 1}`, chain: "solana", mint: this.mint, ...o };
    this.observations.push(obs);
    return obs;
  }

  /** A figure read straight from a response, or its absence with the reason. */
  read(metric: string, unit: string, r: SourceResponse, pointer: string, value: ObservationValue | undefined, opts: { note?: string; pool?: string; coverage?: Coverage } = {}): Observation {
    const present = value !== undefined && value !== null;
    const coverage: Coverage = opts.coverage ?? (present ? "present" : ok(r) ? "missing" : "denied");
    const note = present || opts.coverage ? opts.note : ok(r) ? `${SOURCE_LABEL[r.source]} reports no ${metric.replace(/_/g, " ")} for this token.` : why(r);
    return this.push({
      metric,
      unit,
      value: present ? value : null,
      coverage,
      source: { name: r.source, endpoint: r.endpoint, pointer, retrievedAt: r.retrievedAt, snapshotDigest: r.digest },
      ...(opts.pool ? { poolAddress: opts.pool } : {}),
      ...(note ? { note } : {}),
    });
  }

  /** A figure computed from other observations; the formula and inputs are recorded. */
  computed(metric: string, unit: string, value: number, formula: string, inputs: Observation[], from: SourceResponse, note: string): Observation {
    return this.push({
      metric,
      unit,
      value,
      coverage: "present",
      source: { name: from.source, endpoint: from.endpoint, pointer: "(computed)", retrievedAt: from.retrievedAt, snapshotDigest: from.digest },
      derivation: { formula, inputs: inputs.map((o) => o.id) },
      note,
    });
  }
}

export async function gatherEvidence(mint: string, sources: TokenSources): Promise<Evidence> {
  const [price, token, dex, account, supply, largest] = await Promise.all([
    sources.jupiterPrice(mint),
    sources.jupiterToken(mint),
    sources.dexPairs(mint),
    sources.mintAccount(mint),
    sources.tokenSupply(mint),
    sources.largestAccounts(mint),
  ]);

  const mintInfo = readMint(account);
  const tokenRows = ok(token) && Array.isArray(token.body) ? (token.body as JupiterTokenRow[]) : [];
  // Jupiter's search can return look-alikes first: only the row for this exact mint counts.
  const tokenIndex = tokenRows.findIndex((row) => row?.id === mint);
  const tokenRow = tokenIndex >= 0 ? tokenRows[tokenIndex] : undefined;
  const allPairs = ok(dex) && Array.isArray(dex.body) ? (dex.body as DexPair[]) : [];
  const priceRow = ok(price) ? (price.body as Record<string, { usdPrice?: unknown; priceChange24h?: unknown } | undefined>)[mint] : undefined;
  const jupiterPrice = num(priceRow?.usdPrice);
  const matched = allPairs
    .map((p, index) => ({ p, index, side: p?.baseToken?.address === mint ? ("base" as const) : p?.quoteToken?.address === mint ? ("quote" as const) : undefined, reserve: num(p?.liquidity?.usd) }))
    .filter((x): x is typeof x & { side: "base" | "quote" } => x.side !== undefined && typeof x.p.pairAddress === "string");
  // Anyone can open a pool at any price and report any reserve, so a pool counts only when its price for this
  // token agrees with Jupiter's. Without a Jupiter price there is nothing to check against and every pool counts.
  const offPrice = matched.filter((x) => {
    if (jupiterPrice === null || jupiterPrice <= 0) return false;
    const poolPrice = poolPriceOfToken(x.p, x.side);
    if (poolPrice === null) return false;
    return poolPrice <= 0 || poolPrice / jupiterPrice > POOL_PRICE_FACTOR || jupiterPrice / poolPrice > POOL_PRICE_FACTOR;
  });
  const pairs = matched.filter((x) => !offPrice.includes(x)).sort((a, b) => (b.reserve ?? -1) - (a.reserve ?? -1));
  const deepestBase = pairs.find((x) => x.side === "base");

  const ownSide = deepestBase?.p.baseToken ?? pairs[0]?.p.quoteToken;
  const asset: Asset = {
    mint,
    name: clean(tokenRow?.name) || clean(ownSide?.name) || "Unnamed token",
    symbol: clean(tokenRow?.symbol, 16) || clean(ownSide?.symbol, 16) || "?",
  };

  // ---- Market ----
  const m = new Pack("M", mint);
  m.read("price", "USD", price, `/${mint}/usdPrice`, num(priceRow?.usdPrice) ?? undefined, { note: "Jupiter's price across Solana pools." });
  m.read("price_24h_change", "percent", price, `/${mint}/priceChange24h`, num(priceRow?.priceChange24h) ?? undefined, { note: "Jupiter's 24-hour price change." });
  const volumes = pairs.map((x) => num(x.p.volume?.h24)).filter((n): n is number => n !== null);
  if (volumes.length) {
    m.computed("volume_24h", "USD", round(volumes.reduce((a, b) => a + b, 0), 2), "sum of 24-hour volume over the returned pools", [], dex, "Sum over the on-chain pools DexScreener returned, which are a sample and not every pool. Trading on exchanges is not included.");
  } else m.read("volume_24h", "USD", dex, "/*/volume/h24", undefined);
  m.read("market_cap", "USD", dex, deepestBase ? `/${deepestBase.index}/marketCap` : "/*/marketCap", num(deepestBase?.p.marketCap) ?? undefined, {
    note: "DexScreener's figure from the deepest pool. Sources count circulating supply differently, so treat it as approximate.",
  });
  m.read("fully_diluted_valuation", "USD", dex, deepestBase ? `/${deepestBase.index}/fdv` : "/*/fdv", num(deepestBase?.p.fdv) ?? undefined, { note: "DexScreener's figure from the deepest pool." });
  const supplyValue = ok(supply) ? (supply.body as { result?: { value?: { uiAmountString?: unknown; uiAmount?: unknown } } }).result?.value : undefined;
  const totalSupply = num(supplyValue?.uiAmountString ?? supplyValue?.uiAmount);
  const total = m.read("total_supply", "tokens", supply, "/result/value/uiAmountString", totalSupply ?? undefined, { note: "Supply the mint account reports now, in whole tokens." });
  const circ = m.read("circulating_supply", "tokens", token, `/${Math.max(tokenIndex, 0)}/circSupply`, num(tokenRow?.circSupply) ?? undefined, {
    note: "Jupiter's figure. Each source decides which wallets count as locked.",
  });
  if (typeof circ.value === "number" && totalSupply !== null && totalSupply > 0) {
    m.computed("circulating_share", "percent", round((circ.value / totalSupply) * 100, 2), "circulating_supply / total_supply x 100", [circ, total], token, "Share of total supply that Jupiter counts as circulating.");
  }

  // ---- Liquidity ----
  const l = new Pack("L", mint);
  if (!pairs.length) {
    l.read("pools_returned", "count", dex, "/", ok(dex) ? 0 : undefined, { note: ok(dex) ? "DexScreener lists no pool for this token." : why(dex) });
  } else {
    l.read("pools_returned", "count", dex, "/", pairs.length, { note: "Pools DexScreener returned for this token (at most 30). A sample, not every pool." });
    const reserves = pairs.map((x) => x.reserve).filter((n): n is number => n !== null);
    if (reserves.length) {
      l.computed("pools_reserve_sum", "USD", round(reserves.reduce((a, b) => a + b, 0), 2), "sum of reserve over the returned pools", [], dex, "Counts both sides of each pool. It is not the amount that can be sold without moving the price.");
    }
    for (const { p, index, side } of pairs.slice(0, POOLS_DETAILED)) {
      const pool = p.pairAddress!;
      const label = `${clean(p.dexId, 24) || "pool"} ${clean(p.baseToken?.symbol, 16) || "?"}/${clean(p.quoteToken?.symbol, 16) || "?"}`;
      l.read("pool_reserve", "USD", dex, `/${index}/liquidity/usd`, num(p.liquidity?.usd) ?? undefined, { pool, note: `${label}: reserve, both sides.` });
      l.read("pool_volume_24h", "USD", dex, `/${index}/volume/h24`, num(p.volume?.h24) ?? undefined, { pool, note: `${label}: 24-hour volume.` });
      l.read("pool_buys_24h", "count", dex, `/${index}/txns/h24/buys`, num(p.txns?.h24?.buys) ?? undefined, { pool, note: `${label}: buys in 24 hours.` });
      l.read("pool_sells_24h", "count", dex, `/${index}/txns/h24/sells`, num(p.txns?.h24?.sells) ?? undefined, { pool, note: `${label}: sells in 24 hours.` });
      // A pool's price and change describe its base token, so they are this token's only on the base side.
      if (side === "base") {
        l.read("pool_price", "USD", dex, `/${index}/priceUsd`, num(p.priceUsd) ?? undefined, { pool, note: `${label}: this token's price in the pool.` });
        l.read("pool_price_24h_change", "percent", dex, `/${index}/priceChange/h24`, num(p.priceChange?.h24) ?? undefined, { pool, note: `${label}: 24-hour price change in the pool.` });
      }
    }
  }
  if (offPrice.length) {
    // Last in the pack so the earlier IDs keep their numbers.
    l.computed("pools_set_aside", "count", offPrice.length, `pools whose price for this token is more than ${POOL_PRICE_FACTOR}x away from Jupiter's price`, [], dex, "These pools are left out of every pool figure in this brief (volume, reserve, market cap, pool list). Their price does not match the token's market price, so their reserve and volume cannot be trusted.");
  }

  // ---- Safety ----
  const s = new Pack("S", mint);
  const authority = (metric: string, pointer: string, value: string | null | undefined) => {
    if (mintInfo.state !== "mint") return s.read(metric, "address", account, pointer, undefined, { note: mintInfo.state === "unknown" ? mintInfo.reason : "The mint account could not be read." });
    return value
      ? s.read(metric, "address", account, pointer, value, { note: "This address can still use the authority." })
      : s.read(metric, "address", account, pointer, "none", { coverage: "null", note: "No authority is set: it has been renounced." });
  };
  authority("mint_authority", "/result/value/data/parsed/info/mintAuthority", mintInfo.state === "mint" ? mintInfo.info.mintAuthority : undefined);
  authority("freeze_authority", "/result/value/data/parsed/info/freezeAuthority", mintInfo.state === "mint" ? mintInfo.info.freezeAuthority : undefined);
  s.read("token_program", "text", account, "/result/value/owner", mintInfo.state === "mint" ? mintInfo.info.program : undefined, {
    note: "Token-2022 mints can carry extra issuer controls that this brief does not read.",
  });
  s.read("holder_count", "count", token, `/${Math.max(tokenIndex, 0)}/holderCount`, num(tokenRow?.holderCount) ?? undefined, { note: "Jupiter's count of holding wallets." });
  const largestRows = ok(largest) ? (largest.body as { result?: { value?: Array<{ uiAmountString?: unknown; uiAmount?: unknown }> } }).result?.value : undefined;
  const balances = Array.isArray(largestRows) ? largestRows.map((a) => num(a?.uiAmountString ?? a?.uiAmount)).filter((n): n is number => n !== null).sort((a, b) => b - a) : [];
  const accountsNote = "Token accounts, not owners: one owner can hold several, and pools and exchanges count as holders.";
  if (balances.length && totalSupply !== null && totalSupply > 0) {
    s.computed("largest_holder_share", "percent", round((balances[0]! / totalSupply) * 100, 2), "largest token account / total supply x 100", [total], largest, accountsNote);
    s.computed("top10_holder_share", "percent", round((balances.slice(0, 10).reduce((a, b) => a + b, 0) / totalSupply) * 100, 2), "ten largest token accounts / total supply x 100", [total], largest, accountsNote);
  } else {
    const reason = !ok(largest) ? why(largest) : totalSupply === null ? "The total supply could not be read, so no share can be computed." : "Solana RPC returned no token accounts.";
    s.read("largest_holder_share", "percent", largest, "/result/value", undefined, { coverage: ok(largest) ? "missing" : "denied", note: reason });
    s.read("top10_holder_share", "percent", largest, "/result/value", undefined, { coverage: ok(largest) ? "missing" : "denied", note: reason });
  }
  // Jupiter's own concentration figure, last so the earlier IDs keep their numbers. It is a second, independent
  // reading: the holder scan above is refused for very large mints (first devnet runs: "account index service overloaded").
  const jupiterTop = num(tokenRow?.audit?.topHoldersPercentage);
  const jupiterTopNote = "Jupiter's audit figure for the share of supply held by the largest holders. Jupiter does not say how many holders it counts or whether pools are included, so it is not the same figure as the ten largest token accounts.";
  if (jupiterTop !== null && jupiterTop >= 0 && jupiterTop <= 100) s.computed("top_holders_share_jupiter", "percent", round(jupiterTop, 2), "Jupiter's topHoldersPercentage, rounded to two decimals", [], token, jupiterTopNote);
  else s.read("top_holders_share_jupiter", "percent", token, `/${Math.max(tokenIndex, 0)}/audit/topHoldersPercentage`, undefined, { coverage: ok(token) ? "missing" : "denied", note: ok(token) ? "Jupiter gives no top-holders figure for this token." : why(token) });

  const empty = mintInfo.state !== "mint" && !tokenRow && !pairs.length && priceRow === undefined;
  return {
    asset,
    mint: mintInfo,
    packs: {
      market: { role: "market", mint, observations: m.observations },
      liquidity: { role: "liquidity", mint, observations: l.observations },
      safety: { role: "safety", mint, observations: s.observations },
    },
    empty,
  };
}
