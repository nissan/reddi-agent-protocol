/**
 * `rap-provider doctor`: a read-only preflight. It sends nothing on chain and
 * spends nothing. For a model you run yourself it sends one tiny request to
 * time a cold start. Each line says what was checked and, when it failed,
 * what to do.
 */
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { PublicKey } from "@solana/web3.js";
import { checkProviderCluster, checkTokenAccount, checkTreasuryReadiness, ESCROW_PROTOCOL_TREASURY, token2022MintPosture, treasuryTokenAccount } from "@redditech/x402-solana";
import type { ProviderChain } from "./chain.js";
import { isSolTerms, priceSummary, SOLANA_CLI_DEFAULT_KEY, type ProviderConfig } from "./config.js";
import { mediaPriceText } from "./media-config.js";
import type { ProviderKeyResult } from "./keys.js";
import { agentAddress, readAgentRecord } from "./registry.js";
import { ADL_PATH, maxPerCall, providerAdlText } from "./adl.js";
import { createBusyProbe, loadedOllamaModels, ollamaRoot } from "./busy.js";
import { createSystemOneUpstream, UpstreamError, type Upstream } from "./upstream.js";
import { readSystemOneAnswer, systemOneQuestion } from "./decision.js";
import { publicAddressChecks, type ReachabilityDeps } from "./reachability.js";
import { createMediaDesk, type MediaDesk } from "./media.js";
import { MPP_MPPX_VERSION, MPP_PAY_KIT_VERSION, mppPackagesReady } from "./mpp-charge.js";

export type CheckStatus = "pass" | "warn" | "fail";
export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do about a warning or failure. */
  fix?: string;
}

/** Enough for transaction fees, with room for the rent of a token account. */
export const WALLET_MIN_LAMPORTS = 10_000_000n;
/** The rent an empty system account must hold before it can take a transfer. */
const RENT_EXEMPT_EMPTY_LAMPORTS = 890_880n;
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json?(): Promise<unknown> }>;

export interface DoctorInput {
  config: ProviderConfig;
  chain: ProviderChain;
  key: ProviderKeyResult;
  fetchImpl?: FetchLike;
  /** Stands in for the network under the Anthropic client, for tests. */
  anthropicFetch?: typeof fetch;
  /** Stand-ins for public DNS, the public request and the Tailscale CLI, for tests. */
  reach?: ReachabilityDeps;
  /** True when the directory can be written. Defaults to a real check. */
  canWrite?: (directory: string) => boolean;
  /** The model client for the cold-start check. Defaults to the one `start` uses. */
  upstream?: Upstream;
  /** Milliseconds, for timing the cold-start check. */
  clock?: () => number;
  /** For a media provider: the desk that runs the test job. Defaults to one over the configured adapter and results folder. */
  mediaDesk?: Pick<MediaDesk, "tryJob">;
  /** Whether the optional MPP packages are installed at the checked versions. Defaults to a real check. */
  mppPackages?: () => { ok: true } | { ok: false; message: string };
}

/** What the wallet pays the network for one standard payment it sponsors: two signatures. A refund costs one more. */
export const DIRECT_PAYMENT_FEE_LAMPORTS = 10_000n;
/** Below this many sponsored calls of SOL (twice the balance every provider needs), doctor warns a provider that takes standard payments. */
export const DIRECT_PAYMENT_MIN_CALLS = 2_000n;

/** A cold call that takes this share of `upstream.timeoutMs` or more is too close to the limit. */
export const COLD_START_WARN_SHARE = 0.5;

/**
 * A model on this machine or the operator's own network (where timing it costs
 * nothing): plain http, a private or tailnet address, or a .local / .ts.net name.
 */
export function ownModelServer(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol === "http:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".ts.net")) return true;
  const ip = host.split(".").map(Number);
  if (ip.length !== 4 || ip.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = ip;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

const sol = (lamports: bigint) => `${(Number(lamports) / 1e9).toFixed(4)} SOL`;

function defaultCanWrite(directory: string): boolean {
  let current = resolve(directory);
  // The directory may not exist yet: the nearest existing parent must be writable.
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  try {
    accessSync(current, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function runDoctor(input: DoctorInput): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const { config, chain } = input;
  const { terms } = config;
  const fetchImpl = input.fetchImpl ?? (fetch as unknown as FetchLike);
  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck) => checks.push(check);
  let walletLamports: bigint | undefined;
  /** "ready", or what is wrong with the wallet's own token account, once it has been read. */
  let usualAccount: string | undefined;
  const done = () => ({ ok: checks.every((c) => c.status !== "fail"), checks });

  if (config.media) {
    const perUnit = `${mediaPriceText(config.media.kind, terms.price.outputPerMillion, terms.price.currency)}, at most ${config.media.kind === "image" ? config.media.limits.maxCount : `${config.media.limits.maxSeconds} s`} a job`;
    add({ name: "Configuration", status: "pass", detail: `${config.name}: ${config.media.kind} from ${config.model}, ${perUnit}` });
  } else add({ name: "Configuration", status: "pass", detail: `${config.name}: ${config.model}, ${priceSummary(config)}${config.decision ? `, input up to ${config.decision.maxInputChars} characters` : `, at most ${terms.maxOutputTokens} output tokens a call`}` });

  const adl = providerAdlText(config).report;
  add(
    adl.status === "pass"
      ? { name: "ADL", status: "pass", detail: `ADL v0.3 Level 3, served at ${ADL_PATH}; at most ${maxPerCall(config)} ${terms.price.currency} a call` }
      : { name: "ADL", status: "fail", detail: `the ADL document does not pass Level 3 (${adl.schemaDiagnostics.length} schema problems)`, fix: "Run rap-provider adl --json to see each problem." },
  );

  if (config.paused) {
    add({ name: "Payments", status: "warn", detail: `paused for ${terms.price.currency}: no new locks are taken`, fix: `Remove ${terms.price.currency} from pausedCurrencies (and RAP_PROVIDER_PAUSED_CURRENCIES) and restart to take payments again.` });
  }

  // Nothing else read from this endpoint means anything until it is the right cluster.
  const cluster = await checkProviderCluster(() => chain.readGenesisHash(), config.network, config.genesisHash);
  if (!cluster.ok) {
    add({
      name: "RPC endpoint",
      status: "fail",
      detail: cluster.reason === "wrong_cluster" ? `the endpoint is not ${config.network}` : "the endpoint could not be read",
      fix: cluster.reason === "wrong_cluster" ? `Point SOLANA_RPC_URL (or rpcUrl) at a ${config.network} endpoint.` : "Check SOLANA_RPC_URL (or rpcUrl) and your network connection.",
    });
    return done();
  }
  add({ name: "RPC endpoint", status: "pass", detail: `serves ${config.network}` });

  try {
    const program = await chain.readAccount(terms.programId);
    add(program?.executable
      ? { name: "Escrow program", status: "pass", detail: `deployed at ${terms.programId.toBase58()}` }
      : { name: "Escrow program", status: "fail", detail: `no program at ${terms.programId.toBase58()} on ${config.network}`, fix: "The V1 program may not be deployed on this network yet. Use solana-devnet until the mainnet release." });

    const wallet = await chain.readAccount(new PublicKey(config.wallet));
    const lamports = wallet?.lamports ?? 0n;
    walletLamports = lamports;
    add(lamports >= WALLET_MIN_LAMPORTS
      ? { name: "Wallet balance", status: "pass", detail: `${sol(lamports)} for fees` }
      : { name: "Wallet balance", status: "fail", detail: `${sol(lamports)} held, at least ${sol(WALLET_MIN_LAMPORTS)} needed for fees and account rent`, fix: config.network === "solana-devnet" ? `Fund ${config.wallet} at https://faucet.solana.com (devnet).` : `Send SOL to ${config.wallet}.` });

    if (isSolTerms(terms)) {
      // SOL is paid to the wallet itself, and the fee goes to the treasury's own account, which must already hold its rent.
      const treasury = await chain.readAccount(ESCROW_PROTOCOL_TREASURY);
      add((treasury?.lamports ?? 0n) >= RENT_EXEMPT_EMPTY_LAMPORTS
        ? { name: "Protocol treasury", status: "pass", detail: "ready to receive the protocol fee in SOL" }
        : { name: "Protocol treasury", status: "fail", detail: "the protocol treasury holds too little SOL to receive a small fee", fix: "Report it to the Reddi Agent Protocol team." });
    } else {
      const token = terms;
      const tokenAccount = treasuryTokenAccount({ mint: token.mint, tokenProgram: token.tokenProgram }, token.payee);
      const held = await chain.readAccount(tokenAccount);
      const createCommand = `rap-provider token-account${config.network === "solana-mainnet-beta" ? " --mainnet" : ""}`;
      const heldCheck = checkTokenAccount(tokenAccount, held, { mint: token.mint, tokenProgram: token.tokenProgram, owner: token.payee });
      let recoveryReady = false;
      if (token.payoutAccount) {
        const recovery = checkTokenAccount(token.payoutAccount, await chain.readAccount(token.payoutAccount), { mint: token.mint, tokenProgram: token.tokenProgram, owner: token.payee });
        recoveryReady = recovery.ok;
        add(recovery.ok
          ? { name: "Recovery payout account", status: "pass", detail: `${token.payoutAccount.toBase58()} can receive payouts if the usual account cannot` }
          : { name: "Recovery payout account", status: "fail", detail: `${token.payoutAccount.toBase58()}: ${recovery.detail}`, fix: `Set payoutAccount to a ${token.price.currency} token account this wallet owns, or remove the setting.` });
      }
      usualAccount = heldCheck.ok ? "ready" : heldCheck.detail ?? heldCheck.problem;
      if (heldCheck.ok) {
        add({ name: `${token.price.currency} token account`, status: "pass", detail: `${tokenAccount.toBase58()} receives payouts` });
      } else if (heldCheck.problem === "missing") {
        add({ name: `${token.price.currency} token account`, status: "fail", detail: `${tokenAccount.toBase58()} does not exist, so no payout can land`, fix: `Create it: ${createCommand}` });
      } else if (heldCheck.problem === "frozen" || heldCheck.problem === "memo_required") {
        add({
          name: `${token.price.currency} token account`,
          status: recoveryReady ? "warn" : "fail",
          detail: `${tokenAccount.toBase58()} is ${heldCheck.detail}, so payouts to it fail`,
          fix: recoveryReady ? "Payouts go to your recovery payout account until this is resolved." : heldCheck.problem === "frozen" ? `Ask the issuer to unfreeze it, or set payoutAccount to another ${token.price.currency} token account this wallet owns.` : "Turn off required memos on it (spl-token disable-required-transfer-memos).",
        });
      } else {
        add({ name: `${token.price.currency} token account`, status: "fail", detail: `${tokenAccount.toBase58()} is not this wallet's token account for the mint (${heldCheck.detail})`, fix: `Create it: ${createCommand}` });
      }

      const treasury = await checkTreasuryReadiness((address) => chain.readAccount(address), [{ symbol: token.price.currency, mint: token.mint, tokenProgram: token.tokenProgram }], ESCROW_PROTOCOL_TREASURY);
      const notReady = treasury.items.find((item) => !item.ok);
      add(notReady
        ? { name: "Protocol treasury", status: "fail", detail: `${notReady.name}: ${notReady.detail}`, fix: `The protocol treasury cannot receive ${token.price.currency} fees on this network yet, and a settle does not create its account. This provider refuses calls in ${token.price.currency} until it is ready. ${config.network === "solana-devnet" && notReady.detail.startsWith("missing") ? `On devnet anyone can create it once: spl-token create-account ${token.mint.toBase58()} --owner ${ESCROW_PROTOCOL_TREASURY.toBase58()} --fee-payer <your keypair> --url devnet` : "Report it to the Reddi Agent Protocol team."}` }
        : { name: "Protocol treasury", status: "pass", detail: `ready to receive the protocol fee in ${token.price.currency}` });

      if (token.tokenProgram.toBase58() === TOKEN_2022_PROGRAM) {
        const mint = await chain.readAccount(token.mint);
        if (!mint) {
          add({ name: `${token.price.currency} mint`, status: "fail", detail: "the mint account does not exist", fix: "Check the mint address in the config." });
        } else {
          const posture = token2022MintPosture(mint.data, token.mint);
          add(posture.pausable?.paused
            ? { name: `${token.price.currency} mint`, status: "fail", detail: "the issuer has paused transfers", fix: "Wait until transfers resume, or price in another currency." }
            : posture.transferHookProgram
              ? { name: `${token.price.currency} mint`, status: "warn", detail: `transfers run the issuer's hook program ${posture.transferHookProgram}`, fix: "Read docs/ESCROW-PAYOUT-SAFETY.md before taking payment in this currency." }
              : { name: `${token.price.currency} mint`, status: "pass", detail: "transfers are not paused and no transfer hook is set" });
        }
      }
    }
    if (config.budgets.enabled) {
      // The program pays a budget only to a registered agent: a reserve for an unregistered wallet cannot land.
      const record = await chain.readAccount(agentAddress(terms.programId, terms.payee));
      add(record && record.owner.equals(terms.programId) && readAgentRecord(record.data)
        ? { name: "Pooled budgets", status: "pass", detail: "this wallet is a registered agent, so budgets can reserve slices for it" }
        : { name: "Pooled budgets", status: "warn", detail: "budgets are on, but this wallet is not a registered agent, so no budget can reserve a slice for it", fix: "Run rap-provider register (it needs a public https address), or leave budgets off until you list." });
    }
  } catch {
    add({ name: "Chain accounts", status: "fail", detail: "an account could not be read", fix: "Check the RPC endpoint and try again." });
    return done();
  }

  // Say which file was read, so reading the Solana CLI's default key never comes as a surprise.
  const keyFile = config.keypairPath?.trim();
  const keyNote = keyFile ? ` (read ${keyFile} to compare its public key; nothing from it is printed or sent${keyFile === SOLANA_CLI_DEFAULT_KEY ? ". This is the Solana CLI's default key: set keypairPath to use a dedicated provider wallet" : ""})` : "";
  add(input.key.ok
    ? { name: "Signing key", status: "pass", detail: `the key file belongs to the configured wallet${keyNote}` }
    : { name: "Signing key", status: "fail", detail: `${input.key.message}${keyNote}`, fix: input.key.message.includes("wallet protect") ? "Make the key file private with the command above, then run doctor again." : "Point keypairPath (or RAP_PROVIDER_KEYPAIR_PATH) at the wallet's keypair file, or make a new wallet with rap-provider init --new-wallet --force." });

  if (config.media) {
    for (const check of await mediaChecks(config, input, fetchImpl)) add(check);
  } else if (config.upstream.mock) {
    add({ name: "Model", status: config.network === "solana-mainnet-beta" ? "fail" : "warn", detail: "mock answers are on, so buyers would pay for canned text", fix: "Set upstream.mock to false and upstream.baseUrl to your model before you list." });
  } else if (config.upstream.provider === "anthropic") {
    const model = config.upstream.model;
    if (!config.upstream.apiKey) {
      add({ name: "Model", status: "fail", detail: `${config.upstream.apiKeyEnv} is not set, so Claude cannot be called`, fix: `Set ${config.upstream.apiKeyEnv} to an Anthropic API key in the environment.` });
    } else try {
      const client = new Anthropic({ apiKey: config.upstream.apiKey, maxRetries: 0, timeout: 10_000, ...(input.anthropicFetch ? { fetch: input.anthropicFetch } : {}) });
      await client.models.retrieve(model);
      add({ name: "Model", status: "pass", detail: `the Anthropic API serves ${model}` });
    } catch (error) {
      const status = error instanceof Anthropic.APIError ? error.status : undefined;
      add(typeof status === "number"
        ? { name: "Model", status: "fail", detail: `the Anthropic API answered ${model} with status ${status}`, fix: status === 401 || status === 403 ? `Set ${config.upstream.apiKeyEnv} to a valid Anthropic API key.` : "Check upstream.model is a current Claude model id." }
        : { name: "Model", status: "fail", detail: "the Anthropic API could not be reached", fix: `Check the network can reach api.anthropic.com and that ${config.upstream.apiKeyEnv} is set.` });
    }
  } else if (config.upstream.provider === "systemone" && config.decision?.systemOne) {
    // One unpaid decision on a short input: the only way to know the model is there and answers this question in shape.
    const d = config.decision;
    const started = Date.now();
    try {
      const upstream = createSystemOneUpstream({ baseUrl: config.upstream.baseUrl!, apiKey: config.upstream.apiKey, timeoutMs: Math.min(config.upstream.timeoutMs, 60_000), fetchImpl: fetchImpl as never });
      const answered = await upstream.decide!({ model: config.upstream.model, state: "Hello. This is a test input from rap-provider doctor.", question: systemOneQuestion(d) });
      const read = readSystemOneAnswer(d, answered.answer);
      add(read.ok
        ? { name: "Model", status: "pass", detail: `${config.upstream.model} answered a test decision in ${Date.now() - started} ms, with probabilities, in the declared shape` }
        : { name: "Model", status: "fail", detail: `${config.upstream.model} answered, but not with ${d.answers.kind === "boolean" ? "a probability from 0 to 1" : "a declared label and a probability for each label"}`, fix: "Check upstream.model is a System One decision model and the server's /systemone route answers as Ollama's does." });
    } catch (error) {
      const status = error instanceof UpstreamError ? error.status : undefined;
      add(status !== undefined
        ? { name: "Model", status: "fail", detail: `${config.upstream.baseUrl}/systemone answered with status ${status}`, fix: status === 404 ? "Check upstream.baseUrl ends in /v1, the server is new enough to serve /v1/systemone, and upstream.model is installed there." : status === 401 || status === 403 ? `Set ${config.upstream.apiKeyEnv} to a valid API key.` : "Check upstream.model names a decision model installed on that server." }
        : { name: "Model", status: "fail", detail: `${config.upstream.baseUrl} could not be reached, or did not answer in time`, fix: "Check upstream.baseUrl and that the model server is running." });
    }
  } else {
    try {
      const response = await fetchImpl(`${config.upstream.baseUrl}/models`, { method: "GET", headers: config.upstream.apiKey ? { authorization: `Bearer ${config.upstream.apiKey}` } : {}, signal: AbortSignal.timeout(10_000) });
      add(response.ok
        ? { name: "Model", status: "pass", detail: `${config.upstream.baseUrl} answers` }
        : { name: "Model", status: "fail", detail: `${config.upstream.baseUrl}/models answered with status ${response.status}`, fix: response.status === 401 || response.status === 403 ? `Set ${config.upstream.apiKeyEnv} to a valid API key.` : "Check upstream.baseUrl." });
    } catch {
      add({ name: "Model", status: "fail", detail: `${config.upstream.baseUrl} could not be reached`, fix: "Check upstream.baseUrl and that the model server is running." });
    }
  }

  if (config.busyCheck) {
    const answer = await createBusyProbe(config.busyCheck, { fetchImpl: fetchImpl as never }).check(0);
    const what = config.busyCheck.kind === "ollama" ? "Ollama's loaded models" : config.busyCheck.url;
    add(answer.busy
      ? { name: "Busy check", status: "warn", detail: `busy now (${answer.detail}), so buyers are told to come back later`, fix: `Free the GPU, or check ${what} answers as you expect.` }
      : { name: "Busy check", status: "pass", detail: `free now, asked before every quote (${what})` });
  }

  const u = config.upstream;
  if (!config.media && !u.mock && u.provider === "openai-compatible" && u.baseUrl && ownModelServer(u.baseUrl)) {
    add(await coldStartCheck(config, input, fetchImpl));
  }

  for (const check of await publicAddressChecks(config, input.reach)) add(check);

  const replayDirectory = dirname(resolve(config.replayFile));
  add((input.canWrite ?? defaultCanWrite)(replayDirectory)
    ? { name: "Payment memory", status: "pass", detail: `accepted escrows are remembered in ${config.replayFile}` }
    : { name: "Payment memory", status: "fail", detail: `${replayDirectory} cannot be written`, fix: "Set replayFile to a path this process can write, on a disk that survives restarts." });

  for (const check of directPaymentChecks(config, { walletLamports, usualAccount, canWrite: input.canWrite ?? defaultCanWrite, mppPackages: input.mppPackages ?? mppPackagesReady })) add(check);
  for (const check of uptoChecks(config, { walletLamports, usualAccount, canWrite: input.canWrite ?? defaultCanWrite })) add(check);

  return done();
}

/**
 * A provider that takes standard payments (x402 `exact`, MPP `charge`): the
 * things those rails need that RAP escrow does not. Each payment is a plain
 * transfer the provider's wallet sponsors and submits, straight into the
 * wallet's own token account, recorded in a file so a restart can still refund.
 */
/** SOL a channel holds from the provider wallet while its call runs: the channel's rent and its token account's, plus the fees of the open and the close. Measured on devnet. */
export const UPTO_CHANNEL_FLOAT_LAMPORTS = 1_760_000n;

/**
 * Standard `upto` payments (`payments.upto`): what the rail is, the token
 * account its payout and fee use, whether the wallet's SOL covers the rent of
 * the channels it may hold at once, and whether the channel record can be
 * written. Nothing is listed when it is off.
 */
function uptoChecks(config: ProviderConfig, seen: { walletLamports: bigint | undefined; usualAccount: string | undefined; canWrite: (directory: string) => boolean }): DoctorCheck[] {
  if (!config.upto.enabled) return [];
  const checks: DoctorCheck[] = [];
  checks.push({ name: "Standard upto payments", status: "pass", detail: "on: a buyer deposits the most a call can cost into a payment channel, and this provider is paid what the call used, with the RAP fee in the same transaction and the rest back to the buyer. These calls have no judge and no rating; RAP escrow and Budgets keep those" });
  if (seen.usualAccount !== undefined && seen.usualAccount !== "ready") {
    checks.push({ name: "Standard upto account", status: "fail", detail: `a channel pays only into this wallet's own ${config.terms.price.currency} token account, and the RAP fee leaves from it; it is not usable (${seen.usualAccount}), so no channel could be closed for payment`, fix: "Fix the token account above, or turn payments.upto off until it is fixed." });
  }
  if (seen.walletLamports !== undefined) {
    const channels = seen.walletLamports / UPTO_CHANNEL_FLOAT_LAMPORTS;
    const limit = BigInt(config.upto.maxOpenChannels);
    checks.push(channels >= limit
      ? { name: "Standard upto rent", status: "pass", detail: `this wallet fronts about ${sol(UPTO_CHANNEL_FLOAT_LAMPORTS)} for each open channel and gets most of it back about ten minutes later; it holds enough for the ${limit} channels payments.upto.maxOpenChannels allows at once` }
      : { name: "Standard upto rent", status: "warn", detail: `this wallet fronts about ${sol(UPTO_CHANNEL_FLOAT_LAMPORTS)} for each open channel and gets most of it back about ten minutes later; it holds enough for about ${channels} at once, and payments.upto.maxOpenChannels allows ${limit}`, fix: `Send SOL to ${config.wallet}, or lower payments.upto.maxOpenChannels: a wallet that runs out of SOL can open no channel and close none.` });
  }
  const directory = dirname(resolve(config.upto.file));
  checks.push(seen.canWrite(directory)
    ? { name: "Standard upto record", status: "pass", detail: `channels are recorded in ${config.upto.file}, so a restart closes a channel left open and takes its rent back` }
    : { name: "Standard upto record", status: "fail", detail: `${directory} cannot be written, so a channel left open by a stop would not be closed at the next start and its rent would stay out`, fix: "Set payments.upto.file to a path this process can write, on a disk that survives restarts." });
  return checks;
}

function directPaymentChecks(
  config: ProviderConfig,
  seen: { walletLamports: bigint | undefined; usualAccount: string | undefined; canWrite: (directory: string) => boolean; mppPackages: () => { ok: true } | { ok: false; message: string } },
): DoctorCheck[] {
  const rails = [...(config.exact.enabled ? ["x402 exact"] : []), ...(config.mppCharge.enabled ? ["MPP charge"] : [])];
  if (rails.length === 0) return [];
  const checks: DoctorCheck[] = [];
  const setting = config.exact.enabled && config.mppCharge.enabled ? "payments.exact and payments.mppCharge" : config.exact.enabled ? "payments.exact" : "payments.mppCharge";
  checks.push({ name: "Standard payments", status: "pass", detail: `on for ${rails.join(" and ")}: ${config.decision ? "a buyer pays the price of one decision by plain transfer, sent back if the answer is not a declared one. These calls have no judge and no rating; Budgets keep those" : "a buyer pays the fixed maximum for a call by plain transfer. These calls have no refund of unused tokens, no judge and no rating; RAP escrow and Budgets keep those"}` });

  if (seen.usualAccount !== undefined && seen.usualAccount !== "ready") {
    checks.push({ name: "Standard payment account", status: "fail", detail: `standard payments land only in this wallet's own ${config.terms.price.currency} token account, which is not usable (${seen.usualAccount}); a recovery payout account does not receive them`, fix: `Fix the token account above, or turn ${setting} off until it is fixed.` });
  }

  if (seen.walletLamports !== undefined) {
    const calls = seen.walletLamports / DIRECT_PAYMENT_FEE_LAMPORTS;
    checks.push(calls >= DIRECT_PAYMENT_MIN_CALLS
      ? { name: "Standard payment fees", status: "pass", detail: `this wallet pays the network fee for every standard payment (about ${sol(DIRECT_PAYMENT_FEE_LAMPORTS)} each); it holds enough for about ${calls} of them` }
      : { name: "Standard payment fees", status: "warn", detail: `this wallet pays the network fee for every standard payment (about ${sol(DIRECT_PAYMENT_FEE_LAMPORTS)} each) and holds enough for only about ${calls} of them`, fix: `Send SOL to ${config.wallet}, and keep it topped up: a wallet with no SOL can take no standard payment and send no refund.` });
  }

  const recordDirectory = dirname(resolve(config.exact.file));
  checks.push(seen.canWrite(recordDirectory)
    ? { name: "Standard payment record", status: "pass", detail: `payments and refunds are recorded in ${config.exact.file}, so a restart can still refund a paid call that was not served` }
    : { name: "Standard payment record", status: "fail", detail: `${recordDirectory} cannot be written, so a paid call that was not served could not be refunded after a restart`, fix: "Set payments.exact.file to a path this process can write, on a disk that survives restarts." });

  if (config.mppCharge.enabled) {
    const packages = seen.mppPackages();
    checks.push(packages.ok
      ? { name: "MPP packages", status: "pass", detail: `@solana/pay-kit ${MPP_PAY_KIT_VERSION} and mppx ${MPP_MPPX_VERSION} are installed` }
      : { name: "MPP packages", status: "fail", detail: packages.message.split(": npm install")[0]!, fix: `npm install @solana/pay-kit@${MPP_PAY_KIT_VERSION} mppx@${MPP_MPPX_VERSION} (the provider will not start with MPP charge on until they are there).` });
  }
  return checks;
}

/**
 * A media provider: one small unpaid job through the adapter, measured the
 * way a paid one is, and its signed link opened through the public address.
 */
async function mediaChecks(config: ProviderConfig, input: DoctorInput, fetchImpl: FetchLike): Promise<DoctorCheck[]> {
  const media = config.media!;
  const checks: DoctorCheck[] = [];
  if (media.adapter.type === "mock") checks.push({ name: "Media model", status: "warn", detail: "the mock adapter is on, so buyers would pay for a test tone, a plain image or a one-second clip", fix: "Set media.adapter to your model server before you list." });
  if (!config.budgets.enabled) checks.push({ name: "Media jobs", status: "warn", detail: 'Budgets are off, so buyers can only send one-call jobs ("run") paid by a lock; start, status and collect need a Budget', fix: 'Set budgets.enabled to true (and register) to take jobs that run longer than one call.' });
  let desk: Pick<MediaDesk, "tryJob">;
  try {
    desk = input.mediaDesk ?? createMediaDesk({ media, publicUrl: config.publicUrl, inspectOnly: true });
  } catch {
    checks.push({ name: "Media results", status: "fail", detail: `${media.results.dir} cannot be used to keep results`, fix: "Set media.results.dir to a folder this process can write, on a disk with room for the results." });
    return checks;
  }
  if (media.adapter.type === "comfyui") {
    // No test job here: it would take the GPU, perhaps from the provider's own renders.
    let queue: { queue_running?: unknown; queue_pending?: unknown } | undefined;
    try {
      const response = await fetchImpl(`${media.adapter.baseUrl}/queue`, { method: "GET", signal: AbortSignal.timeout(5_000) });
      if (response.status === 200) queue = (await response.json?.()) as typeof queue;
    } catch {
      // Said below.
    }
    const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
    if (!queue || typeof queue !== "object") checks.push({ name: "Media model", status: "fail", detail: "ComfyUI did not answer at media.adapter.baseUrl", fix: "Start ComfyUI and check media.adapter.baseUrl (its address and port, such as http://127.0.0.1:8188)." });
    else checks.push({ name: "Media model", status: "pass", detail: `ComfyUI answers (${count(queue.queue_running)} running, ${count(queue.queue_pending)} waiting). No test job was run, because it would use your GPU: try one paid job on devnet before you list` });
    return checks;
  }
  if (media.adapter.type === "rgpu") {
    // No test job here either: rgpu would run it on the GPU, perhaps ahead of the provider's own work.
    const rgpu = media.adapter;
    let health: Record<string, unknown> | undefined;
    let status: number | undefined;
    try {
      const response = await fetchImpl(`${rgpu.baseUrl}/health`, { method: "GET", headers: rgpu.token ? { authorization: `Bearer ${rgpu.token}` } : {}, signal: AbortSignal.timeout(5_000) });
      status = response.status;
      if (response.status === 200) health = (await response.json?.()) as typeof health;
    } catch {
      // Said below.
    }
    if (status === 401) {
      checks.push({ name: "Media model", status: "fail", detail: "rgpu refused the kit's token", fix: `Set ${rgpu.tokenEnv} to rgpu's auth token (the variable its auth.token_env names).` });
      return checks;
    }
    if (!health || typeof health !== "object") {
      checks.push({ name: "Media model", status: "fail", detail: "rgpu did not answer at media.adapter.baseUrl", fix: "Start rgpu and set media.adapter.baseUrl to its address on this machine, such as http://127.0.0.1:8777 or this machine's tailnet address and port 8777." });
      return checks;
    }
    const models = health.models && typeof health.models === "object" ? (health.models as Record<string, unknown>)[media.kind] : undefined;
    const entry = models && typeof models === "object" && !Array.isArray(models) ? (models as Record<string, unknown>)[rgpu.model] : Array.isArray(models) && models.includes(rgpu.model) ? {} : undefined;
    if (entry === undefined) {
      checks.push({ name: "Media model", status: "fail", detail: `rgpu does not offer ${rgpu.model} for ${media.kind}`, fix: `Set media.adapter.model to one of rgpu's ${media.kind} models (rgpu lists them at /health).` });
      return checks;
    }
    // rgpu holds a kept job to the model's defaults: a longer clip or a bigger image than those is refused there.
    const defaults = entry && typeof entry === "object" ? ((entry as { params?: Record<string, unknown> }).params ?? {}) : {};
    if (media.kind === "video" && rgpu.fps && typeof defaults.frames === "number" && media.limits.maxSeconds * rgpu.fps + 1 > defaults.frames) {
      checks.push({ name: "Media model", status: "fail", detail: `${rgpu.model} makes at most ${defaults.frames} frames, under ${media.limits.maxSeconds} s at ${rgpu.fps} fps`, fix: `Lower media.limits.maxSeconds to ${Math.floor((defaults.frames - 1) / rgpu.fps)} or less.` });
      return checks;
    }
    const tooBig = media.kind === "image" && typeof defaults.width === "number" && typeof defaults.height === "number" ? rgpu.sizes.filter((size) => { const [w, h] = size.split("x").map(Number) as [number, number]; return w * h > (defaults.width as number) * (defaults.height as number) || Math.max(w, h) > Math.max(defaults.width as number, defaults.height as number); }) : [];
    if (tooBig.length > 0) {
      checks.push({ name: "Media model", status: "fail", detail: `rgpu will not make ${tooBig.join(", ")} with ${rgpu.model}: bigger than its default ${String(defaults.width)}x${String(defaults.height)}`, fix: "Take those sizes out of media.adapter.sizes." });
      return checks;
    }
    const jobs = health.jobs && typeof health.jobs === "object" ? (health.jobs as Record<string, unknown>) : {};
    checks.push({ name: "Media model", status: "pass", detail: `rgpu offers ${rgpu.model} (${Number(jobs.running) || 0} running, ${Number(jobs.queued) || 0} waiting). No test job was run, because it would use your GPU: try one paid job on devnet before you list` });
    return checks;
  }
  if (media.adapter.type === "command" && !existsSync(media.adapter.command)) {
    checks.push({ name: "Media model", status: "fail", detail: "the program media.adapter.command names is not there", fix: "Set media.adapter.command to the full path of the program that makes your results (the interpreter, such as python3, with your script in args)." });
    return checks;
  }
  const tried = await desk.tryJob();
  if (!tried.ok) {
    checks.push({ name: "Media test job", status: "fail", detail: tried.detail, fix: media.adapter.type === "mock" ? "Report this: the mock adapter should always work." : media.adapter.type === "command" ? `Run your program by hand with a job file to see what it says; the last failure's output is in ${join(resolve(media.results.dir), "work", "last-error.txt")}. It must exit with 0 and write its ${media.kind} file into the job's "out" folder.` : `Check media.adapter.baseUrl and that the model server is running${media.adapter.apiKeyEnv ? `, and ${media.adapter.apiKeyEnv} if it needs a key` : ""}.` });
    return checks;
  }
  try {
    checks.push({ name: "Media test job", status: "pass", detail: `${tried.detail}; nothing was charged` });
    let status: number | undefined;
    try {
      status = (await fetchImpl(tried.link, { method: "GET", signal: AbortSignal.timeout(10_000) })).status;
    } catch {
      // Not running, or not reachable: said below.
    }
    if (status === 200) checks.push({ name: "Media links", status: "pass", detail: "a signed link to the test file opens through the public address" });
    else if (status === 403) checks.push({ name: "Media links", status: "fail", detail: "the running provider refused a link this folder signed", fix: "Run doctor from the folder the provider runs in, so both use the same media.results.dir." });
    else checks.push({ name: "Media links", status: "warn", detail: status === undefined ? "the public address did not answer, so a signed link could not be tried" : `a signed link answered with status ${status} at the public address`, fix: "Start the provider (rap-provider start) and run doctor again; if it is running, check the public address reaches it." });
  } finally {
    tried.cleanup();
  }
  return checks;
}

/**
 * Times one tiny request to the model. With Ollama it says whether the model
 * was already loaded, since a warm answer says nothing about a cold one.
 */
async function coldStartCheck(config: ProviderConfig, input: DoctorInput, fetchImpl: FetchLike): Promise<DoctorCheck> {
  const u = config.upstream;
  const clock = input.clock ?? Date.now;
  const limit = u.timeoutMs;
  let wasLoaded: boolean | undefined;
  if (config.busyCheck?.kind === "ollama") {
    try {
      const response = await fetchImpl(`${ollamaRoot(u.baseUrl!)}/api/ps`, { method: "GET", signal: AbortSignal.timeout(5_000) });
      if (response.ok && response.json) {
        const ours = (n: string) => (n.includes(":") ? n : `${n}:latest`);
        wasLoaded = loadedOllamaModels(await response.json()).some((n) => ours(n) === ours(u.model));
      }
    } catch {
      // Unknown: timed as it comes.
    }
  }
  const upstream = input.upstream ?? (await import("./server.js")).upstreamFor(config);
  const started = clock();
  try {
    await upstream.createChatCompletion({ model: u.model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 });
  } catch {
    const ms = clock() - started;
    return ms >= limit * 0.95
      ? { name: "Cold start", status: "warn", detail: `the model did not answer within upstream.timeoutMs (${secs(limit)})`, fix: COLD_FIX }
      : { name: "Cold start", status: "warn", detail: "a one-token request to the model failed", fix: "Check the model server is running and upstream.model names a model it has." };
  }
  const ms = clock() - started;
  const timed = `${secs(ms)} for a one-token answer${wasLoaded === true ? " (the model was already loaded, so this is a warm time)" : wasLoaded === false ? " (the model was not loaded, so this includes loading it)" : ""}`;
  if (ms >= limit * COLD_START_WARN_SHARE) {
    return { name: "Cold start", status: "warn", detail: `${timed}, near the ${secs(limit)} upstream.timeoutMs: a paid call on a cold model may time out after the buyer locks`, fix: COLD_FIX };
  }
  return { name: "Cold start", status: "pass", detail: `${timed}, well inside the ${secs(limit)} upstream.timeoutMs${wasLoaded === true && !u.warmUp ? ". Run doctor with the model unloaded to time a cold start" : ""}` };
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const COLD_FIX = 'Turn on upstream.warmUp ({ "onStart": true, "keepWarmMinutes": 10 }), set OLLAMA_KEEP_ALIVE (for example 30m) so the model stays loaded, pick a smaller model, or raise upstream.timeoutMs.';

const MARK: Record<CheckStatus, string> = { pass: "ok  ", warn: "warn", fail: "FAIL" };

export function formatDoctor(result: { ok: boolean; checks: DoctorCheck[] }): string {
  const lines = result.checks.flatMap((c) => [`${MARK[c.status]}  ${c.name}: ${c.detail}`, ...(c.fix && c.status !== "pass" ? [`      ${c.fix}`] : [])]);
  const failed = result.checks.filter((c) => c.status === "fail").length;
  const warned = result.checks.filter((c) => c.status === "warn").length;
  lines.push("", failed > 0 ? `${failed} to fix before taking payments.` : warned > 0 ? `Ready, with ${warned} to look at.` : "Ready.");
  return lines.join("\n");
}
