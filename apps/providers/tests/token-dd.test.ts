import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { UpstreamError, UpstreamRefusal, type PgPool, type Upstream, type UpstreamRequest } from "@redditech/provider-kit";
import { loadProvider, PROVIDERS, type ProviderName } from "../lib/providers.ts";
import { gatherEvidence, readMint } from "../lib/token-dd/packs.ts";
import { HttpTokenSources, rpcErrorText, type SourceResponse, type TokenSources } from "../lib/token-dd/sources.ts";
import { createTokenDueDiligenceUpstream, MIN_MAX_TOKENS, readRequest, type Brief, type Prompts } from "../lib/token-dd/upstream.ts";
import type { SourceName } from "../lib/token-dd/types.ts";

// Synthetic responses shaped like the live ones (from Reddi-REDD's fixtures). Not market facts.
const MINT = "F8ZJwgFP3Nihc39goyHXNfdTtgMauw6bEMjSpn6P94Lp";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const BODIES = {
  price: { [MINT]: { usdPrice: 0.4221, blockId: 389000001, decimals: 6, priceChange24h: -3.0 } },
  token: [
    { id: "ACMEfake1111111111111111111111111111111111111", symbol: "ACME", name: "ACME look-alike", circSupply: 999999999, holderCount: 12 },
    { id: MINT, name: "Acme Protocol", symbol: "ACME", decimals: 6, circSupply: 101200000, totalSupply: 250000000, holderCount: 21650, audit: { mintAuthorityDisabled: true, topHoldersPercentage: 14.986162731922303 } },
  ],
  dex: [
    { chainId: "solana", dexId: "orca", pairAddress: "9vqYJjDUFecLL2xPUC4Rc7hyCtZ6iJ4mDiVZX7aFXoAe", baseToken: { address: MINT, symbol: "ACME" }, quoteToken: { address: USDC, symbol: "USDC" }, priceUsd: "0.4225", txns: { h24: { buys: 400, sells: 380 } }, volume: { h24: 210000 }, priceChange: { h24: -2.9 }, liquidity: { usd: 480000 }, fdv: 105625000, marketCap: 42757000 },
    { chainId: "solana", dexId: "raydium", pairAddress: "4LMMDrG6fFyiugkbx2jN27Y1f1SWKESmpi1kg6CPLpMW", baseToken: { address: MINT, symbol: "ACME" }, quoteToken: { address: SOL, symbol: "SOL" }, priceUsd: "0.4211", txns: { h24: { buys: 1500, sells: 1400 } }, volume: { h24: 870500 }, priceChange: { h24: -3.2 }, liquidity: { usd: 1262000 }, fdv: 168440000, marketCap: 42110000 },
    { chainId: "solana", dexId: "meteora", pairAddress: "2QdhepnKRTLjjSqPL1PtKNwqrUkoLee5Gqs8bvZhRdMv", baseToken: { address: "OtherToken11111111111111111111111111111111", symbol: "OTHER" }, quoteToken: { address: "AlsoNotThisMint1111111111111111111111111111", symbol: "X" }, liquidity: { usd: 999999999 } },
  ],
  account: { result: { context: { slot: 1 }, value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { program: "spl-token", parsed: { type: "mint", info: { decimals: 6, supply: "250000000000000", mintAuthority: null, freezeAuthority: "Fr33zeAuthority1111111111111111111111111111" } } } } } },
  supply: { result: { value: { amount: "250000000000000", decimals: 6, uiAmount: 250000000, uiAmountString: "250000000" } } },
  largest: { result: { value: [{ uiAmountString: "25000000" }, { uiAmountString: "50000000" }, ...Array.from({ length: 10 }, () => ({ uiAmountString: "2500000" }))] } },
};

function response(source: SourceName, endpoint: string, body: unknown, status = 200): SourceResponse {
  return { source, endpoint, status, body, retrievedAt: "2026-12-13T00:00:00.000Z", digest: "d".repeat(64), ...(status === 200 ? {} : { error: `HTTP ${status}` }) };
}

function sources(over: Partial<Record<keyof typeof BODIES, SourceResponse>> = {}): TokenSources {
  return {
    jupiterPrice: async () => over.price ?? response("jupiter", "/price/v3", BODIES.price),
    jupiterToken: async () => over.token ?? response("jupiter-tokens", "/tokens/v2/search", BODIES.token),
    dexPairs: async () => over.dex ?? response("dexscreener", "/token-pairs/v1/solana/{mint}", BODIES.dex),
    mintAccount: async () => over.account ?? response("solana-rpc", "getAccountInfo", BODIES.account),
    tokenSupply: async () => over.supply ?? response("solana-rpc", "getTokenSupply", BODIES.supply),
    largestAccounts: async () => over.largest ?? response("solana-rpc", "getTokenLargestAccounts", BODIES.largest),
  };
}

const PROMPTS: Prompts = { market: "MARKET PROMPT", liquidity: "LIQUIDITY PROMPT", safety: "SAFETY PROMPT", composer: "COMPOSER PROMPT" };

/** A model that answers each role from a table, keyed by the role's system prompt. */
function model(answers: Partial<Record<keyof Prompts, string | Error>>, seen: UpstreamRequest[] = []): Upstream {
  return {
    async createChatCompletion(request) {
      seen.push(request);
      const role = (Object.keys(PROMPTS) as (keyof Prompts)[]).find((r) => PROMPTS[r] === request.messages[0]!.content)!;
      const answer = answers[role];
      if (answer === undefined || answer instanceof Error) throw answer ?? new UpstreamError("the model could not be reached");
      return { choices: [{ message: { role: "assistant", content: answer } }], usage: { prompt_tokens: 100, completion_tokens: 50 } };
    },
  };
}

const GOOD = {
  market: JSON.stringify({ findings: [{ text: "The price is $0.4221 [M1], a 24-hour change of -3% [M2].", claims: [{ observationId: "M1", value: 0.4221, unit: "USD" }, { observationId: "M2", value: -3, unit: "percent" }] }] }),
  liquidity: JSON.stringify({ findings: [{ text: "The deepest pool holds $1,262,000 in reserve [L3].", claims: [{ observationId: "L3", value: 1262000, unit: "USD" }] }] }),
  safety: JSON.stringify({ findings: [{ text: "The mint authority has been renounced [S1]. The ten largest token accounts hold 38% of supply [S6].", claims: [{ observationId: "S6", value: 38, unit: "percent" }] }] }),
  composer: JSON.stringify({ summary: "Price and change are reported [M1] [M2]. The mint authority is renounced [S1].", open_questions: ["Who holds the freeze authority?"] }),
};

const ask = (upstream: Upstream, content: string, max_tokens = 24000) => upstream.createChatCompletion({ model: "test-model", messages: [{ role: "system", content: "kit prompt ".repeat(400) }, { role: "user", content }], max_tokens });
const contentOf = (body: Record<string, unknown>) => (body.choices as Array<{ message: { content: string } }>)[0]!.message.content;
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    return error;
  }
  assert.fail("expected the call to be refused");
};

test("a request names exactly one mint, as text or JSON; a name never starts a run", () => {
  assert.deepEqual(readRequest(MINT), { mint: MINT, format: "markdown" });
  assert.deepEqual(readRequest(`Please check ${MINT} for me`), { mint: MINT, format: "markdown" });
  assert.deepEqual(readRequest(JSON.stringify({ mint: MINT, format: "json" })), { mint: MINT, format: "json" });
  assert.ok("problem" in readRequest("JUP"));
  assert.ok("problem" in readRequest(JSON.stringify({ token: "Jupiter" })));
  assert.ok("problem" in readRequest(`${MINT} and ${SOL}`));
});

test("the evidence packs carry each figure with its source, and ignore look-alikes and other tokens' pools", async () => {
  const e = await gatherEvidence(MINT, sources());
  assert.deepEqual(e.asset, { mint: MINT, name: "Acme Protocol", symbol: "ACME" });
  const by = (role: "market" | "liquidity" | "safety", metric: string) => e.packs[role].observations.filter((o) => o.metric === metric);
  assert.equal(by("market", "price")[0]!.value, 0.4221);
  assert.equal(by("market", "price")[0]!.source.name, "jupiter");
  assert.equal(by("market", "volume_24h")[0]!.value, 1080500);
  // The deepest pool where this token is the base, not the first one listed.
  assert.equal(by("market", "market_cap")[0]!.value, 42110000);
  assert.equal(by("market", "total_supply")[0]!.value, 250000000);
  // The row for this exact mint, not the look-alike Jupiter's search lists first.
  assert.equal(by("market", "circulating_supply")[0]!.value, 101200000);
  assert.equal(by("market", "circulating_share")[0]!.value, 40.48);
  assert.deepEqual(by("market", "circulating_share")[0]!.derivation!.inputs, ["M7", "M6"]);
  assert.equal(by("liquidity", "pools_returned")[0]!.value, 2);
  assert.equal(by("liquidity", "pools_reserve_sum")[0]!.value, 1742000);
  assert.deepEqual(by("liquidity", "pool_reserve").map((o) => [o.value, o.poolAddress]), [[1262000, "4LMMDrG6fFyiugkbx2jN27Y1f1SWKESmpi1kg6CPLpMW"], [480000, "9vqYJjDUFecLL2xPUC4Rc7hyCtZ6iJ4mDiVZX7aFXoAe"]]);
  assert.deepEqual([by("safety", "mint_authority")[0]!.value, by("safety", "mint_authority")[0]!.coverage], ["none", "null"]);
  assert.deepEqual([by("safety", "freeze_authority")[0]!.value, by("safety", "freeze_authority")[0]!.coverage], ["Fr33zeAuthority1111111111111111111111111111", "present"]);
  assert.equal(by("safety", "holder_count")[0]!.value, 21650);
  assert.equal(by("safety", "largest_holder_share")[0]!.value, 20);
  assert.equal(by("safety", "top10_holder_share")[0]!.value, 38);
  for (const role of ["market", "liquidity", "safety"] as const) for (const o of e.packs[role].observations) assert.equal(o.mint, MINT);
});

test("a pool whose price disagrees with Jupiter's is set aside from every pool figure", async () => {
  // Shaped like the fifth devnet run: a pool priced the token about 4,900x Jupiter's price and reported the largest reserve.
  const spoof = { chainId: "solana", dexId: "meteora", pairAddress: "HytGMpgATNyqF2pH1rvZ3JsK3EFneSSb66cTPRLs1va5", baseToken: { address: MINT, symbol: "ACME" }, quoteToken: { address: "MMfake11111111111111111111111111111111111111", symbol: "MM" }, priceUsd: "2068.5", txns: { h24: { buys: 3, sells: 1 } }, volume: { h24: 5800000 }, priceChange: { h24: 0 }, liquidity: { usd: 7674450 }, fdv: 517125000000, marketCap: 209332200000 };
  // A quote-side pool whose implied price (priceUsd / priceNative) is far too low.
  const cheapQuote = { chainId: "solana", dexId: "orca", pairAddress: "CheapQuote111111111111111111111111111111111", baseToken: { address: SOL, symbol: "SOL" }, quoteToken: { address: MINT, symbol: "ACME" }, priceUsd: "140", priceNative: "35000", liquidity: { usd: 900000 }, volume: { h24: 400000 } };
  // A fair quote-side pool (140 / 331.7 = 0.422) still counts.
  const fairQuote = { chainId: "solana", dexId: "orca", pairAddress: "FairQuote1111111111111111111111111111111111", baseToken: { address: SOL, symbol: "SOL" }, quoteToken: { address: MINT, symbol: "ACME" }, priceUsd: "140", priceNative: "331.7", liquidity: { usd: 100000 }, volume: { h24: 1000 } };
  const e = await gatherEvidence(MINT, sources({ dex: response("dexscreener", "/token-pairs/v1/solana/{mint}", [spoof, cheapQuote, fairQuote, ...BODIES.dex]) }));
  const by = (role: "market" | "liquidity" | "safety", metric: string) => e.packs[role].observations.filter((o) => o.metric === metric);
  assert.equal(by("market", "market_cap")[0]!.value, 42110000);
  assert.equal(by("market", "fully_diluted_valuation")[0]!.value, 168440000);
  assert.equal(by("market", "volume_24h")[0]!.value, 1081500);
  assert.equal(by("liquidity", "pools_returned")[0]!.value, 3);
  assert.equal(by("liquidity", "pools_reserve_sum")[0]!.value, 1842000);
  assert.ok(!by("liquidity", "pool_reserve").some((o) => o.poolAddress === spoof.pairAddress || o.poolAddress === cheapQuote.pairAddress));
  const aside = by("liquidity", "pools_set_aside")[0]!;
  assert.equal(aside.value, 2);
  assert.equal(aside, e.packs.liquidity.observations.at(-1));
  // Without a Jupiter price there is nothing to check against: every pool counts, and nothing is set aside.
  const unchecked = await gatherEvidence(MINT, sources({ price: response("jupiter", "/price/v3", null, 429), dex: response("dexscreener", "/token-pairs/v1/solana/{mint}", [spoof, ...BODIES.dex]) }));
  assert.equal(unchecked.packs.market.observations.find((o) => o.metric === "market_cap")!.value, 209332200000);
  assert.ok(!unchecked.packs.liquidity.observations.some((o) => o.metric === "pools_set_aside"));
});

test("a figure a source did not give is recorded as not available with the reason, never guessed", async () => {
  const e = await gatherEvidence(MINT, sources({ price: response("jupiter", "/price/v3", null, 429), largest: response("solana-rpc", "getTokenLargestAccounts", null, 0), account: response("solana-rpc", "getAccountInfo", null, 0) }));
  const price = e.packs.market.observations.find((o) => o.metric === "price")!;
  assert.deepEqual([price.value, price.coverage], [null, "denied"]);
  assert.match(price.note!, /Jupiter Price API v3 did not answer \(HTTP 429\)/);
  const top = e.packs.safety.observations.find((o) => o.metric === "top10_holder_share")!;
  assert.deepEqual([top.value, top.coverage], [null, "denied"]);
  const authority = e.packs.safety.observations.find((o) => o.metric === "mint_authority")!;
  assert.deepEqual([authority.value, authority.coverage], [null, "denied"]);
  assert.equal(e.mint.state, "unknown");
  assert.equal(e.empty, false);
});

test("the mint account says whether the address is a mint at all", () => {
  assert.equal(readMint(response("solana-rpc", "getAccountInfo", { result: { value: null } })).state, "not_found");
  assert.equal(readMint(response("solana-rpc", "getAccountInfo", { result: { value: { owner: "11111111111111111111111111111111", data: ["", "base64"] } } })).state, "not_a_mint");
  assert.equal(readMint(response("solana-rpc", "getAccountInfo", { result: { value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { parsed: { type: "account", info: {} } } } } })).state, "not_a_mint");
  assert.equal(readMint(response("solana-rpc", "getAccountInfo", null, 0)).state, "unknown");
});

test("one call returns a cited brief and bills the four model calls together", async () => {
  const seen: UpstreamRequest[] = [];
  const upstream = createTokenDueDiligenceUpstream({ model: model(GOOD, seen), prompts: PROMPTS, sources: sources() });
  const body = await ask(upstream, MINT);
  const text = contentOf(body);
  assert.match(text, /^# Due diligence brief: Acme Protocol \(ACME\)/);
  assert.match(text, /The price is \$0\.4221 \[M1\]/);
  assert.match(text, /The deepest pool holds \$1,262,000 in reserve \[L3\]/);
  assert.match(text, /Price and change are reported \[M1\] \[M2\]/);
  assert.match(text, /- \[M1\] price: 0\.4221 USD\. Jupiter Price API v3 \/price\/v3/);
  assert.match(text, /Sources: Jupiter Price API v3, DexScreener, Solana RPC, Jupiter Tokens API v2\./);
  assert.doesNotMatch(text, /coingecko/i);
  assert.deepEqual(body.usage, { prompt_tokens: 400, completion_tokens: 200, total_tokens: 600 });
  assert.equal(seen.length, 4);
  // Each specialist gets a share of the buyer's output limit; the composer runs last and gets what they left
  // (three specialists answered with 50 tokens each), so together they cannot pass it.
  const limitOf = (name: keyof Prompts) => seen.find((r) => r.messages[0]!.content === PROMPTS[name])!.max_tokens;
  assert.deepEqual(["market", "liquidity", "safety"].map((n) => limitOf(n as keyof Prompts)), [6720, 6720, 6720]);
  assert.equal(limitOf("composer"), 24000 - 3 * 50);
  // A specialist sees only its own pack.
  const marketPack = JSON.parse(seen.find((r) => r.messages[0]!.content === PROMPTS.market)!.messages[1]!.content) as { role: string; observations: Array<{ id: string }> };
  assert.equal(marketPack.role, "market");
  assert.ok(marketPack.observations.every((o) => o.id.startsWith("M")));
});

test("a statement whose number does not match its evidence is withheld, and so is a summary that adds a number", async () => {
  const wrong = JSON.stringify({ findings: [{ text: "The price is $0.55 [M1].", claims: [{ observationId: "M1", value: 0.55, unit: "USD" }] }, { text: "Volume was $1,080,500 over 24 hours [M3].", claims: [{ observationId: "M3", value: 1080500, unit: "USD" }] }] });
  const inventive = JSON.stringify({ summary: "Volume is reported [M3] and the token could reach $5 soon.", open_questions: [] });
  const upstream = createTokenDueDiligenceUpstream({ model: model({ ...GOOD, market: wrong, composer: inventive }), prompts: PROMPTS, sources: sources() });
  const brief = JSON.parse(contentOf(await ask(upstream, JSON.stringify({ mint: MINT, format: "json" })))) as Brief;
  const market = brief.sections.find((s) => s.role === "market")!;
  assert.deepEqual(market.findings.map((f) => f.status), ["withheld", "ok"]);
  assert.match(market.findings[0]!.reasons.join(" "), /M1 is 0\.4221, claim says 0\.55/);
  assert.equal(brief.summary.status, "withheld");
  // The JSON answer carries every observation, cited or not.
  assert.ok(brief.evidence.length > 20);
  const text = contentOf(await ask(createTokenDueDiligenceUpstream({ model: model({ ...GOOD, market: wrong, composer: inventive }), prompts: PROMPTS, sources: sources() }), MINT));
  assert.doesNotMatch(text, /0\.55/);
  assert.doesNotMatch(text, /\$5 soon/);
  assert.match(text, /Withheld \(1\)/);
});

test("a specialist cut off at its output limit says so, so the buyer knows to allow more output", async () => {
  // A model that reasons before it writes can spend its whole share of max_tokens and stop mid-JSON (first devnet run, 13 Dec 2026).
  const base = model(GOOD);
  const cut: Upstream = {
    async createChatCompletion(request) {
      if (request.messages[0]!.content !== PROMPTS.liquidity) return base.createChatCompletion(request);
      return { choices: [{ message: { role: "assistant", content: '{"findings": [{"text": "The deepest pool' }, finish_reason: "length" }], usage: { prompt_tokens: 100, completion_tokens: request.max_tokens } };
    },
  };
  const text = contentOf(await ask(createTokenDueDiligenceUpstream({ model: cut, prompts: PROMPTS, sources: sources() }), MINT));
  assert.match(text, /## Liquidity\n\nNot available: the answer was cut off at its output limit: allow more output tokens \(max_tokens\) and send the mint again\./);
  assert.match(text, /The price is \$0\.4221/);
});

test("a provider can require more output room than the bare minimum, and refuses less before any work", async () => {
  const seen: UpstreamRequest[] = [];
  const upstream = createTokenDueDiligenceUpstream({ model: model(GOOD, seen), prompts: PROMPTS, sources: sources(), minMaxTokens: 32000 });
  await assert.rejects(ask(upstream, MINT, 8000), (error: unknown) => error instanceof UpstreamRefusal && error.code === "max_tokens_too_low" && /at least 32000/.test(error.message));
  assert.equal(seen.length, 0);
  assert.match(contentOf(await ask(upstream, MINT, 32000)), /The price is \$0\.4221/);
});

test("a specialist that fails leaves its section marked not available; the rest of the brief still stands", async () => {
  const upstream = createTokenDueDiligenceUpstream({ model: model({ ...GOOD, liquidity: "I cannot answer in JSON.", safety: new UpstreamError("the model answered with status 429", 429) }), prompts: PROMPTS, sources: sources() });
  const body = await ask(upstream, MINT);
  const text = contentOf(body);
  assert.match(text, /## Liquidity\n\nNot available: the specialist's answer was not valid findings\./);
  assert.match(text, /## Safety\n\nNot available: the model answered with status 429\./);
  assert.match(text, /The price is \$0\.4221/);
  // Three calls returned (market, liquidity, composer); the failed one reports no usage.
  assert.deepEqual(body.usage, { prompt_tokens: 300, completion_tokens: 150, total_tokens: 450 });
});

test("nothing is reported as usage when the request is refused or no model call returns", async () => {
  const calls: UpstreamRequest[] = [];
  const make = (s: TokenSources, answers = GOOD as Partial<Record<keyof Prompts, string | Error>>) => createTokenDueDiligenceUpstream({ model: model(answers, calls), prompts: PROMPTS, sources: s });
  const noMint = await refusal(ask(make(sources()), "Tell me about Jupiter"));
  assert.ok(noMint instanceof UpstreamRefusal);
  assert.deepEqual([noMint.status, noMint.code], [400, "mint_required"]);
  const tooSmall = await refusal(ask(make(sources()), MINT, MIN_MAX_TOKENS - 1));
  assert.ok(tooSmall instanceof UpstreamRefusal);
  assert.equal(tooSmall.code, "max_tokens_too_low");
  const missing = await refusal(ask(make(sources({ account: response("solana-rpc", "getAccountInfo", { result: { value: null } }) })), MINT));
  assert.ok(missing instanceof UpstreamRefusal);
  assert.deepEqual([missing.status, missing.code], [404, "mint_not_found"]);
  const wallet = await refusal(ask(make(sources({ account: response("solana-rpc", "getAccountInfo", { result: { value: { owner: "11111111111111111111111111111111", data: ["", "base64"] } } }) })), MINT));
  assert.ok(wallet instanceof UpstreamRefusal);
  assert.equal(wallet.code, "not_a_mint");
  const down = (source: SourceName, endpoint: string) => response(source, endpoint, null, 0);
  const dark = await refusal(ask(make(sources({ price: down("jupiter", "/price/v3"), token: down("jupiter-tokens", "/tokens/v2/search"), dex: down("dexscreener", "/token-pairs"), account: down("solana-rpc", "getAccountInfo"), supply: down("solana-rpc", "getTokenSupply"), largest: down("solana-rpc", "getTokenLargestAccounts") })), MINT));
  assert.ok(dark instanceof UpstreamRefusal);
  assert.deepEqual([dark.status, dark.code], [503, "evidence_unavailable"]);
  assert.equal(calls.length, 0, "no model call is made for a refused request");
  const silent = await refusal(ask(make(sources(), {}), MINT));
  assert.ok(silent instanceof UpstreamError && !(silent instanceof UpstreamRefusal));
});

test("a slow specialist is cut off in time for the composer to answer", async () => {
  const slow: Upstream = {
    createChatCompletion: (request) =>
      request.messages[0]!.content === PROMPTS.safety
        ? new Promise(() => {})
        : model({ ...GOOD, composer: JSON.stringify({ summary: "Price and change are reported [M1] [M2].", open_questions: [] }) }).createChatCompletion(request),
  };
  const upstream = createTokenDueDiligenceUpstream({ model: slow, prompts: PROMPTS, sources: sources(), deadlineMs: 3_000 });
  const text = contentOf(await ask(upstream, MINT));
  assert.match(text, /## Safety\n\nNot available: the model did not answer in time\./);
  assert.match(text, /## In short\n\nPrice and change are reported/);
});

test("billed input never passes the bound the buyer was quoted on", async () => {
  const big: Upstream = { createChatCompletion: async () => ({ choices: [{ message: { content: GOOD.market } }], usage: { prompt_tokens: 50_000, completion_tokens: 10 } }) };
  const upstream = createTokenDueDiligenceUpstream({ model: big, prompts: PROMPTS, sources: sources() });
  const messages = [{ role: "system", content: "x".repeat(1000) }, { role: "user", content: MINT }];
  const body = await upstream.createChatCompletion({ model: "m", messages, max_tokens: 24000 });
  assert.equal((body.usage as { prompt_tokens: number }).prompt_tokens, 1000 + MINT.length);
});

test("a live source that fails or stalls answers as unavailable, without quoting its URL", async () => {
  const rpcUrl = "https://rpc.example.com/?api-key=SECRET";
  const failing = new HttpTokenSources({ rpcUrl, fetchImpl: (async () => { throw new Error(`connect failed ${rpcUrl}`); }) as typeof fetch });
  const r = await failing.tokenSupply(MINT);
  assert.deepEqual([r.status, r.error], [0, "request failed"]);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  const stalled = new HttpTokenSources({ rpcUrl, timeoutMs: 20, fetchImpl: (() => new Promise(() => {})) as typeof fetch });
  assert.match((await stalled.jupiterPrice(MINT)).error!, /no answer within 20 ms/);
  const rpcError = new HttpTokenSources({ rpcUrl, fetchImpl: (async () => new Response(JSON.stringify({ error: { code: -32602 } }), { status: 200 })) as typeof fetch });
  assert.equal((await rpcError.mintAccount(MINT)).status, 502);
  const seen: string[] = [];
  const keyed = new HttpTokenSources({ rpcUrl, jupiterApiKey: "jk", fetchImpl: (async (url: string, init: RequestInit) => { seen.push(`${url} ${JSON.stringify(init.headers ?? {})}`); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch });
  await keyed.jupiterPrice(MINT);
  await keyed.dexPairs(MINT);
  assert.match(seen[0]!, /api\.jup\.ag\/price\/v3\?ids=.* \{"x-api-key":"jk"\}/);
  assert.match(seen[1]!, /api\.dexscreener\.com\/token-pairs\/v1\/solana\/.* \{\}/);
});

// ---- The five listings in this project ----

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out;
}
function wallet() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { address: base58(pub), keypair: JSON.stringify([...seed, ...pub]) };
}
const pool: PgPool = { query: async () => ({ rows: [] }), connect: async () => { throw new Error("not in this test"); } };
const TOKEN_NAMES = ["token-market", "token-liquidity", "token-safety", "brief-composer", "token-due-diligence"] as const satisfies readonly ProviderName[];
const ROLE_PROMPTS = { TOKEN_MARKET_PROMPT: "Market instructions.", TOKEN_LIQUIDITY_PROMPT: "Liquidity instructions.", TOKEN_SAFETY_PROMPT: "Safety instructions.", BRIEF_COMPOSER_PROMPT: "Composer instructions." };
function env(name: ProviderName, overrides: Record<string, string | undefined> = {}) {
  const prefix = (PROVIDERS[name] as { prefix: string }).prefix;
  const w = wallet();
  return { PROVIDERS_PUBLIC_ORIGIN: "https://providers.example.com", OPENROUTER_API_KEY: "test", [`${prefix}_WALLET`]: w.address, [`${prefix}_KEYPAIR`]: w.keypair, ...ROLE_PROMPTS, ...overrides };
}

for (const name of TOKEN_NAMES) {
  test(`${name} serves devnet only, on a free model, at the listed price`, () => {
    const devnet = loadProvider(name, env(name), () => pool);
    assert.ok(devnet.ok, devnet.ok ? "" : devnet.message);
    const c = devnet.provider.config;
    assert.equal(c.network, "solana-devnet");
    assert.equal(c.publicUrl, `https://providers.example.com/${name}`);
    assert.match(c.name, /^RAP /);
    assert.match(c.model, /:free$/);
    assert.deepEqual([c.terms.price.currency, c.terms.price.inputPerMillion, c.terms.price.outputPerMillion], ["USDC", "0.39", "1.56"]);
    assert.equal(c.budgets.enabled, true);
    assert.doesNotMatch(`${c.name} ${c.description}`, /coingecko/i);
  });

  test(`${name} serves mainnet on Claude Haiku 5.5 at its list rate x 1.30, judge-free, with no devnet wording`, () => {
    const mainnet = loadProvider(name, env(name, { PROVIDERS_NETWORK: "mainnet", ANTHROPIC_API_KEY: "test", SOLANA_RPC_URL: "https://rpc.example.com" }), () => pool);
    assert.ok(mainnet.ok, mainnet.ok ? "" : mainnet.message);
    const c = mainnet.provider.config;
    assert.equal(c.network, "solana-mainnet-beta");
    assert.equal(c.model, "claude-haiku-5-5");
    assert.equal(c.upstream.provider, "anthropic");
    // Haiku 5.5 lists $0.10 in / $0.50 out per million (platform.claude.com pricing, read 14 Dec 2026); x 1.30.
    assert.deepEqual([c.terms.price.currency, c.terms.price.inputPerMillion, c.terms.price.outputPerMillion], ["USDC", "0.13", "0.65"]);
    assert.equal(c.budgets.enabled, true);
    assert.deepEqual(c.budgets.acceptedJudges, []);
    assert.doesNotMatch(`${c.name} ${c.description}`, /devnet|free model|coingecko/i);
    const keyless = loadProvider(name, env(name, { PROVIDERS_NETWORK: "mainnet", SOLANA_RPC_URL: "https://rpc.example.com" }), () => pool);
    assert.equal(keyless.ok, false);
  });
}

test("the due-diligence provider needs all four role prompts and a model key, and prices the prompts into its quote", () => {
  const name = "token-due-diligence";
  for (const variable of Object.keys(ROLE_PROMPTS)) {
    const loaded = loadProvider(name, env(name, { [variable]: undefined }), () => pool);
    assert.equal(loaded.ok, false);
    assert.match((loaded as { message: string }).message, new RegExp(variable));
  }
  const noKey = loadProvider(name, env(name, { OPENROUTER_API_KEY: undefined }), () => pool);
  assert.equal(noKey.ok, false);
  assert.match((noKey as { message: string }).message, /OPENROUTER_API_KEY/);
  const loaded = loadProvider(name, env(name), () => pool);
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.message);
  assert.equal(loaded.provider.config.systemPrompt, Object.values(ROLE_PROMPTS).join("\n\n"));
  assert.ok(loaded.provider.config.terms.maxOutputTokens >= MIN_MAX_TOKENS);
});

test("an RPC error is reported by its code and a cleaned message, never with an address or a key", async () => {
  assert.equal(rpcErrorText({ code: -32010, message: "JUP... excluded from account secondary indexes; this RPC method unavailable for key" }), "RPC error -32010: JUP... excluded from account secondary indexes; this RPC method unavailable for key");
  assert.equal(rpcErrorText({ code: -32000, message: "upstream https://mainnet.helius-rpc.com/?api-key=0f1e2d3c-aaaa-bbbb-cccc-1234567890ab failed for 0f1e2d3c-aaaa-bbbb-cccc-1234567890ab" }), "RPC error -32000: upstream failed for");
  assert.equal(rpcErrorText({ message: 42 }), "RPC returned an error");
  // Through the source: the detail is logged, and the evidence keeps a reason with no number for a model to repeat.
  const logged: Record<string, unknown>[] = [];
  const fetchImpl = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Too many accounts requested" } }), { status: 200 })) as typeof fetch;
  const largest = await new HttpTokenSources({ rpcUrl: "https://rpc.example/?api-key=secret-key-value-000000000000", fetchImpl, largestAccountsRetryDelayMs: 1, log: (event) => logged.push(event) }).largestAccounts(MINT);
  // The scan is tried three times, and each refusal is logged.
  assert.deepEqual(logged, Array.from({ length: 3 }, () => ({ event: "token_dd_rpc_error", method: "getTokenLargestAccounts", detail: "RPC error -32602: Too many accounts requested" })));
  assert.equal(largest.error, "RPC returned an error");
  const e = await gatherEvidence(MINT, sources({ largest }));
  const share = e.packs.safety.observations.find((o) => o.metric === "largest_holder_share")!;
  assert.equal(share.note, "Solana RPC did not answer (RPC returned an error).");
  assert.ok(!JSON.stringify([e, logged]).includes("secret-key-value"));
});

test("the volume note carries no number of its own, so a sentence about volume is not withheld for an uncited count", async () => {
  const e = await gatherEvidence(MINT, sources());
  const volume = e.packs.market.observations.find((o) => o.metric === "volume_24h")!;
  assert.ok(volume.note && !/\d/.test(volume.note));
});

test("Jupiter's top-holders figure is its own observation, so concentration is still reported when the holder scan is refused", async () => {
  const refused = response("solana-rpc", "getTokenLargestAccounts", { error: { code: -32603, message: "account index service overloaded, please try again." } }, 502);
  const e = await gatherEvidence(MINT, sources({ largest: { ...refused, error: "RPC returned an error" } }));
  const obs = e.packs.safety.observations;
  const jupiter = obs.find((o) => o.metric === "top_holders_share_jupiter")!;
  assert.equal(jupiter.value, 14.99);
  assert.equal(jupiter.unit, "percent");
  assert.equal(jupiter.source.name, "jupiter-tokens");
  assert.equal(obs.at(-1), jupiter, "added last, so the earlier IDs keep their numbers");
  assert.ok(jupiter.note && !/\d/.test(jupiter.note));
  assert.notEqual(obs.find((o) => o.metric === "top10_holder_share")!.coverage, "present");
  // A token Jupiter has no figure for says so rather than guessing.
  const bare = await gatherEvidence(MINT, sources({ token: response("jupiter-tokens", "/tokens/v2/search", [{ id: MINT, name: "Acme Protocol", symbol: "ACME", holderCount: 5 }]) }));
  const none = bare.packs.safety.observations.find((o) => o.metric === "top_holders_share_jupiter")!;
  assert.notEqual(none.coverage, "present");
  assert.equal(none.note, "Jupiter gives no top-holders figure for this token.");
});

test("the holder scan is tried again after an RPC error and stops at the first answer", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(JSON.stringify(calls < 3 ? { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "account index service overloaded, please try again." } } : BODIES.largest), { status: 200 });
  }) as typeof fetch;
  const logged: Record<string, unknown>[] = [];
  const largest = await new HttpTokenSources({ rpcUrl: "https://rpc.example", fetchImpl, largestAccountsRetryDelayMs: 1, log: (event) => logged.push(event) }).largestAccounts(MINT);
  assert.equal(calls, 3);
  assert.equal(largest.status, 200);
  assert.equal(logged.length, 2);
  // Still refused after three attempts: the error stands, and it is not tried a fourth time.
  calls = -10;
  const failed = await new HttpTokenSources({ rpcUrl: "https://rpc.example", fetchImpl, largestAccountsRetryDelayMs: 1, log: () => {} }).largestAccounts(MINT);
  assert.equal(calls, -7);
  assert.equal(failed.error, "RPC returned an error");
});
