/**
 * RAP's own first-party providers (#832; Code Review and Build Plan added 11 Dec 2026), each on its own path of this one
 * Vercel project. The configs are the reviewed files in
 * deploy/first-party-providers; what differs per deployment comes from the
 * project's environment, and the secrets only from its sensitive variables:
 *
 * - PROVIDERS_NETWORK: "devnet" (the default) or "mainnet".
 * - PROVIDERS_PUBLIC_ORIGIN: where this project is served, such as
 *   https://providers.agent-protocol.reddi.tech. Each provider is at /<name>.
 * - PROVIDER_KIT_DATABASE_URL (sensitive): the server-side Postgres connection
 *   for the provider_kit schema.
 * - <NAME>_WALLET, <NAME>_KEYPAIR (sensitive) and <NAME>_PROMPT (sensitive) per
 *   provider, such as HUMANISER_WALLET. The AUDD providers (mainnet only:
 *   devnet has no AUDD) have their own wallet and key, such as
 *   HUMANISER_AUDD_WALLET, so each is its own registry listing priced in
 *   AUDD, and share the prompt of the provider they price in AUDD. The SOL
 *   providers (mainnet only) work the same way (HUMANISER_SOL_WALLET); they
 *   are paid from Budgets locked in SOL only.
 * - The model keys named in the configs (OPENROUTER_API_KEY on devnet;
 *   OPENAI_API_KEY and ANTHROPIC_API_KEY on mainnet), and on mainnet
 *   SOLANA_RPC_URL (sensitive: it carries the RPC key).
 * - <NAME>_SOLANA_AGENT_ASSET per provider, such as HUMANISER_SOLANA_AGENT_ASSET:
 *   its asset on the Solana Agent Registry (8004-solana), so its ADL and
 *   /.well-known/agent-registration.json name it. The kit's single
 *   RAP_SOLANA_AGENT_ASSET is ignored here: this project serves several
 *   providers and each has its own asset.
 * - <NAME>_METAPLEX_AGENT_ASSET per provider, such as HUMANISER_METAPLEX_AGENT_ASSET:
 *   its Core asset on the Metaplex Agent Registry (minted by `rap-provider
 *   agent-registry register --registry metaplex` with the provider's own key),
 *   so the ADL and registration file name both registries. The kit's single
 *   RAP_METAPLEX_AGENT_ASSET is ignored here for the same reason.
 *
 * A provider that is not fully set up refuses calls with 503 and logs why; it
 * never starts with a placeholder or a missing secret.
 *
 * Budget-paid calls go through the launch Budget bonus (lib/launch-bonus.ts),
 * which stays off until LAUNCH_BONUS_STARTS_AT is set.
 */
import { createServerlessProvider, parseProviderConfig, upstreamFor, type PgPool, type ProviderConfigFile, type ServerlessProvider, type Upstream } from "@redditech/provider-kit";
import { HttpTokenSources, PUBLIC_MAINNET_RPC, type TokenSources } from "./token-dd/sources.ts";
import { createTokenDueDiligenceUpstream, type PromptName } from "./token-dd/upstream.ts";
import { launchBonusHooks, launchBonusSettings, PostgresLaunchBonusStore } from "./launch-bonus.ts";
import humaniserDevnet from "../../../deploy/first-party-providers/humaniser.devnet.provider.json" with { type: "json" };
import humaniserMainnet from "../../../deploy/first-party-providers/humaniser.mainnet.provider.json" with { type: "json" };
import writingStyleDevnet from "../../../deploy/first-party-providers/writing-style.devnet.provider.json" with { type: "json" };
import writingStyleMainnet from "../../../deploy/first-party-providers/writing-style.mainnet.provider.json" with { type: "json" };
import scriptWriterDevnet from "../../../deploy/first-party-providers/script-writer.devnet.provider.json" with { type: "json" };
import scriptWriterMainnet from "../../../deploy/first-party-providers/script-writer.mainnet.provider.json" with { type: "json" };
import codeReviewDevnet from "../../../deploy/first-party-providers/code-review.devnet.provider.json" with { type: "json" };
import codeReviewMainnet from "../../../deploy/first-party-providers/code-review.mainnet.provider.json" with { type: "json" };
import buildPlanDevnet from "../../../deploy/first-party-providers/build-plan.devnet.provider.json" with { type: "json" };
import buildPlanMainnet from "../../../deploy/first-party-providers/build-plan.mainnet.provider.json" with { type: "json" };
import researchDevnet from "../../../deploy/first-party-providers/research.devnet.provider.json" with { type: "json" };
import researchMainnet from "../../../deploy/first-party-providers/research.mainnet.provider.json" with { type: "json" };
import costEstimateDevnet from "../../../deploy/first-party-providers/cost-estimate.devnet.provider.json" with { type: "json" };
import costEstimateMainnet from "../../../deploy/first-party-providers/cost-estimate.mainnet.provider.json" with { type: "json" };
import tokenMarketDevnet from "../../../deploy/first-party-providers/token-market.devnet.provider.json" with { type: "json" };
import tokenMarketMainnet from "../../../deploy/first-party-providers/token-market.mainnet.provider.json" with { type: "json" };
import tokenLiquidityDevnet from "../../../deploy/first-party-providers/token-liquidity.devnet.provider.json" with { type: "json" };
import tokenLiquidityMainnet from "../../../deploy/first-party-providers/token-liquidity.mainnet.provider.json" with { type: "json" };
import tokenSafetyDevnet from "../../../deploy/first-party-providers/token-safety.devnet.provider.json" with { type: "json" };
import tokenSafetyMainnet from "../../../deploy/first-party-providers/token-safety.mainnet.provider.json" with { type: "json" };
import briefComposerDevnet from "../../../deploy/first-party-providers/brief-composer.devnet.provider.json" with { type: "json" };
import briefComposerMainnet from "../../../deploy/first-party-providers/brief-composer.mainnet.provider.json" with { type: "json" };
import tokenDueDiligenceDevnet from "../../../deploy/first-party-providers/token-due-diligence.devnet.provider.json" with { type: "json" };
import tokenDueDiligenceMainnet from "../../../deploy/first-party-providers/token-due-diligence.mainnet.provider.json" with { type: "json" };
import humaniserAuddMainnet from "../../../deploy/first-party-providers/humaniser-audd.mainnet.provider.json" with { type: "json" };
import writingStyleAuddMainnet from "../../../deploy/first-party-providers/writing-style-audd.mainnet.provider.json" with { type: "json" };
import scriptWriterAuddMainnet from "../../../deploy/first-party-providers/script-writer-audd.mainnet.provider.json" with { type: "json" };
import humaniserSolMainnet from "../../../deploy/first-party-providers/humaniser-sol.mainnet.provider.json" with { type: "json" };
import writingStyleSolMainnet from "../../../deploy/first-party-providers/writing-style-sol.mainnet.provider.json" with { type: "json" };
import scriptWriterSolMainnet from "../../../deploy/first-party-providers/script-writer-sol.mainnet.provider.json" with { type: "json" };

/**
 * `freeModelOnDevnet`: the devnet listing must name a free model (an id ending
 * in ":free"), so devnet, where nothing is earned, can never spend on a model.
 * `dueDiligence`: the provider is the token due-diligence orchestrator
 * (lib/token-dd): it has no prompt of its own and uses the four role prompts.
 */
type Entry = { prefix: string; promptPrefix?: string; devnet?: unknown; mainnet?: unknown; freeModelOnDevnet?: true; dueDiligence?: true };

/** The role prompts the due-diligence provider sends, by the provider whose prompt each is. */
const DUE_DILIGENCE_PROMPTS: Record<PromptName, string> = {
  market: "TOKEN_MARKET_PROMPT",
  liquidity: "TOKEN_LIQUIDITY_PROMPT",
  safety: "TOKEN_SAFETY_PROMPT",
  composer: "BRIEF_COMPOSER_PROMPT",
};

export const PROVIDERS = {
  humaniser: { prefix: "HUMANISER", devnet: humaniserDevnet, mainnet: humaniserMainnet },
  "writing-style": { prefix: "WRITING_STYLE", devnet: writingStyleDevnet, mainnet: writingStyleMainnet },
  "script-writer": { prefix: "SCRIPT_WRITER", devnet: scriptWriterDevnet, mainnet: scriptWriterMainnet },
  "humaniser-audd": { prefix: "HUMANISER_AUDD", promptPrefix: "HUMANISER", mainnet: humaniserAuddMainnet },
  "writing-style-audd": { prefix: "WRITING_STYLE_AUDD", promptPrefix: "WRITING_STYLE", mainnet: writingStyleAuddMainnet },
  "script-writer-audd": { prefix: "SCRIPT_WRITER_AUDD", promptPrefix: "SCRIPT_WRITER", mainnet: scriptWriterAuddMainnet },
  "humaniser-sol": { prefix: "HUMANISER_SOL", promptPrefix: "HUMANISER", mainnet: humaniserSolMainnet },
  "writing-style-sol": { prefix: "WRITING_STYLE_SOL", promptPrefix: "WRITING_STYLE", mainnet: writingStyleSolMainnet },
  "script-writer-sol": { prefix: "SCRIPT_WRITER_SOL", promptPrefix: "SCRIPT_WRITER", mainnet: scriptWriterSolMainnet },
  "code-review": { prefix: "CODE_REVIEW", devnet: codeReviewDevnet, mainnet: codeReviewMainnet },
  "build-plan": { prefix: "BUILD_PLAN", devnet: buildPlanDevnet, mainnet: buildPlanMainnet },
  research: { prefix: "RESEARCH", devnet: researchDevnet, mainnet: researchMainnet },
  "cost-estimate": { prefix: "COST_ESTIMATE", devnet: costEstimateDevnet, mainnet: costEstimateMainnet },
  // Ported from Reddi-REDD (13 Dec 2026). Devnet on a free model; mainnet on Claude Sonnet 5.5 (Nissan's choice, 14 Dec 2026),
  // priced at its list rate ($2/$10 per million, read 14 Dec 2026) x 1.30 under Nissan's rule for paid upstreams.
  "token-market": { prefix: "TOKEN_MARKET", devnet: tokenMarketDevnet, mainnet: tokenMarketMainnet, freeModelOnDevnet: true },
  "token-liquidity": { prefix: "TOKEN_LIQUIDITY", devnet: tokenLiquidityDevnet, mainnet: tokenLiquidityMainnet, freeModelOnDevnet: true },
  "token-safety": { prefix: "TOKEN_SAFETY", devnet: tokenSafetyDevnet, mainnet: tokenSafetyMainnet, freeModelOnDevnet: true },
  "brief-composer": { prefix: "BRIEF_COMPOSER", devnet: briefComposerDevnet, mainnet: briefComposerMainnet, freeModelOnDevnet: true },
  "token-due-diligence": { prefix: "TOKEN_DUE_DILIGENCE", devnet: tokenDueDiligenceDevnet, mainnet: tokenDueDiligenceMainnet, freeModelOnDevnet: true, dueDiligence: true },
} as const satisfies Record<string, Entry>;

export type ProviderName = keyof typeof PROVIDERS;
export type Loaded = { ok: true; provider: ServerlessProvider } | { ok: false; message: string };
type Env = Record<string, string | undefined>;

const DEVNET_RPC_URL = "https://api.devnet.solana.com";

/**
 * The least output room a devnet due-diligence call may ask for. The free devnet model reasons before it writes: on
 * 13 Dec 2026 a call with max_tokens 8000 cut every specialist off mid-answer and was charged for an empty brief,
 * and the same call with 24000 used 17,890 and returned 16 checked findings. On 14 Dec 2026 a 24000 call still cut
 * the market analyst off at its 6,720 share, so the floor is 32000 (each analyst 8,960). A smaller ask is refused uncharged.
 */
export const DEVNET_DUE_DILIGENCE_MIN_MAX_TOKENS = 32_000;

/** A slot's block time in ms, from the RPC. Throws when the slot has none, so the call is refused rather than priced on a guess. */
export function rpcBlockTime(rpcUrl: string, fetchImpl: typeof fetch = fetch) {
  return async (slot: bigint): Promise<number> => {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBlockTime", params: [Number(slot)] }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`getBlockTime failed: HTTP ${response.status}`);
    const body = (await response.json()) as { result?: unknown };
    if (typeof body.result !== "number" || !Number.isSafeInteger(body.result) || body.result <= 0) throw new Error("slot has no block time");
    return body.result * 1000;
  };
}

export const isProviderName = (name: string): name is ProviderName => Object.hasOwn(PROVIDERS, name);

function network(env: Env): "devnet" | "mainnet" | undefined {
  const value = env.PROVIDERS_NETWORK?.trim() || "devnet";
  return value === "devnet" || value === "mainnet" ? value : undefined;
}

function origin(env: Env): string | undefined {
  const value = env.PROVIDERS_PUBLIC_ORIGIN?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** One provider, built from its reviewed config and this deployment's environment. */
export function loadProvider(name: ProviderName, env: Env, pool: () => PgPool | undefined, log?: (event: Record<string, unknown>) => void, test?: { tokenSources?: TokenSources; model?: Upstream }): Loaded {
  const net = network(env);
  if (!net) return { ok: false, message: 'PROVIDERS_NETWORK must be "devnet" or "mainnet"' };
  const base = origin(env);
  if (!base) return { ok: false, message: "PROVIDERS_PUBLIC_ORIGIN must be an https origin, such as https://providers.example.com" };
  const entry: Entry = PROVIDERS[name];
  const reviewedConfig = entry[net];
  if (!reviewedConfig) return { ok: false, message: `${name} serves ${net === "devnet" ? "mainnet" : "devnet"} only` };
  if (net === "devnet" && entry.freeModelOnDevnet && !String((reviewedConfig as { model?: unknown }).model ?? "").endsWith(":free")) {
    return { ok: false, message: `${name} must name a free model on devnet (an id ending in ":free")` };
  }
  const wallet = env[`${entry.prefix}_WALLET`]?.trim();
  if (!wallet) return { ok: false, message: `${entry.prefix}_WALLET is not set` };
  const db = pool();
  if (!db) return { ok: false, message: "PROVIDER_KIT_DATABASE_URL is not set" };
  // The key and replay files are for a long-running server; here the key, the
  // prompt and the records come from the environment and the database.
  const { keypairPath: _k, replayFile: _r, systemPromptFile: _s, ...reviewed } = reviewedConfig as ProviderConfigFile & Record<string, unknown>;
  const agentAsset = env[`${entry.prefix}_SOLANA_AGENT_ASSET`]?.trim();
  const metaplexAsset = env[`${entry.prefix}_METAPLEX_AGENT_ASSET`]?.trim();
  const reviewedRegistry = (reviewed as { solanaAgentRegistry?: Record<string, unknown> }).solanaAgentRegistry;
  let file = {
    ...reviewed,
    wallet,
    publicUrl: `${base}/${name}`,
    ...(agentAsset || metaplexAsset
      ? { solanaAgentRegistry: { ...reviewedRegistry, ...(agentAsset ? { asset: agentAsset } : {}), ...(metaplexAsset ? { metaplexAsset } : {}) } }
      : {}),
  } as ProviderConfigFile;
  let dueDiligence: Upstream | undefined;
  if (entry.dueDiligence) {
    const prompts = {} as Record<PromptName, string>;
    for (const [role, variable] of Object.entries(DUE_DILIGENCE_PROMPTS) as [PromptName, string][]) {
      const prompt = env[variable]?.trim();
      if (!prompt) return { ok: false, message: `no system prompt is set: put it in ${variable}` };
      prompts[role] = prompt;
    }
    // The four prompts are what the model is sent, so they are the listing's system prompt: the quote prices them in.
    file = { ...file, systemPrompt: (Object.keys(DUE_DILIGENCE_PROMPTS) as PromptName[]).map((role) => prompts[role]).join("\n\n") };
    const parsed = parseProviderConfig(file, env);
    if (!parsed.ok) return { ok: false, message: `config: ${parsed.errors.join("; ")}` };
    if (!test?.model && !parsed.config.upstream.mock && !parsed.config.upstream.apiKey) return { ok: false, message: `no model key is set: put it in ${parsed.config.upstream.apiKeyEnv}` };
    dueDiligence = createTokenDueDiligenceUpstream({
      model: test?.model ?? upstreamFor(parsed.config),
      prompts,
      ...(net === "devnet" ? { minMaxTokens: Math.min(DEVNET_DUE_DILIGENCE_MIN_MAX_TOKENS, parsed.config.terms.maxOutputTokens) } : {}),
      // Evidence is always read from Solana mainnet, whichever network the provider is paid on.
      sources: test?.tokenSources ?? new HttpTokenSources({ rpcUrl: env.TOKEN_DD_RPC_URL?.trim() || PUBLIC_MAINNET_RPC, ...(env.JUPITER_API_KEY?.trim() ? { jupiterApiKey: env.JUPITER_API_KEY.trim() } : {}) }),
    });
  }
  // One project, several providers: never let a project-wide asset name them all.
  const { RAP_SOLANA_AGENT_ASSET: _shared, RAP_METAPLEX_AGENT_ASSET: _sharedMetaplex, ...providerEnv } = env;
  const bonusSettings = launchBonusSettings(env);
  if (!bonusSettings.ok && !bonusSettings.off) log?.({ event: "launch_bonus_settings_invalid", provider: name, reason: bonusSettings.message, alert: true });
  const bonus = launchBonusHooks({
    settings: () => bonusSettings,
    store: new PostgresLaunchBonusStore(db),
    blockTimeMs: rpcBlockTime(env.SOLANA_RPC_URL?.trim() || DEVNET_RPC_URL),
  });
  return createServerlessProvider({
    file,
    env: providerEnv,
    pool: db,
    budgetCallPricing: bonus.budgetCallPricing,
    budgetCallPricingVoided: bonus.budgetCallPricingVoided,
    onBudgetDone: bonus.onBudgetDone,
    keyEnv: `${entry.prefix}_KEYPAIR`,
    ...(dueDiligence ? { upstream: dueDiligence } : { promptEnv: `${entry.promptPrefix ?? entry.prefix}_PROMPT` }),
    basePath: `/${name}`,
    ...(log ? { log } : {}),
  });
}
