/** Starts the provider: loads the key, opens the payment memory, and serves the handler over HTTP. */
import { FileBudgetSliceStore } from "./budgets.js";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { createProviderChain, type ProviderChain } from "./chain.js";
import { tokenTerms, type ProviderConfig } from "./config.js";
import { createProviderHandler, paidCallTimeoutMs } from "./handler.js";
import { EXACT_OFFER_SECONDS, FileExactJournal, referenceExactSettler, type ExactSettler } from "./exact.js";
import { FileUptoJournal, referenceUptoDesk, type UptoDesk } from "./upto.js";
import { Connection } from "@solana/web3.js";
import { referenceMppChargeDesk, type MppChargeDesk, type MppSignatureStatus } from "./mpp-charge.js";
import { SOLANA_GENESIS_HASHES, solanaCaip2 } from "@redditech/x402-solana";
import { loadProviderKey } from "./keys.js";
import { FileReplayStore } from "./replay.js";
import { FileSessionStore } from "./sessions.js";
import { FilePendingSettleStore } from "./pending.js";
import { dirname, join } from "node:path";
import { MeteredSessionLedger } from "@redditech/x402-solana";
import { createMediaDesk, type MediaDesk } from "./media.js";
import { createAnthropicUpstream, createMockUpstream, createOpenAiCompatibleUpstream, createSystemOneUpstream, type Upstream } from "./upstream.js";

/** How often sessions are checked for an idle timeout or a refund window that is about to open. */
export const SESSION_SWEEP_MS = 30_000;

export type StartResult = { ok: true; server: Server; close: () => Promise<void> } | { ok: false; message: string };

/** How long a client may take to send its headers, and its whole request. */
export const HEADERS_TIMEOUT_MS = 15_000;
export const REQUEST_TIMEOUT_MS = 60_000;

/** Serves a fetch-style handler on a Node HTTP server. */
export function serve(handler: (request: Request) => Promise<Response>, origin: string): Server {
  const server = createServer(async (req, res) => {
    try {
      const request = new Request(new URL(req.url ?? "/", origin), {
        method: req.method,
        headers: req.headers as HeadersInit,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : (Readable.toWeb(req) as unknown as BodyInit),
        duplex: "half",
      } as RequestInit);
      const response = await handler(request);
      // A body the handler stopped reading (too large) is not drained: the connection is closed instead.
      const unread = !req.complete;
      res.writeHead(response.status, { ...Object.fromEntries(response.headers.entries()), ...(unread ? { connection: "close" } : {}) });
      // Bytes, not text: a media provider's result files are binary.
      res.end(Buffer.from(await response.arrayBuffer()), () => {
        if (unread) req.destroy();
      });
    } catch {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "internal_error", message: "The provider hit an unexpected error." } }));
    }
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  return server;
}

export function upstreamFor(config: ProviderConfig): Upstream {
  const u = config.upstream;
  if (u.mock) return createMockUpstream();
  if (u.provider === "anthropic") return createAnthropicUpstream({ apiKey: u.apiKey, timeoutMs: u.timeoutMs, ...(u.effort ? { effort: u.effort } : {}), ...(u.thinking ? { thinking: u.thinking } : {}), ...(u.webSearch ? { webSearch: u.webSearch } : {}) });
  if (u.provider === "systemone" && u.baseUrl) return createSystemOneUpstream({ baseUrl: u.baseUrl, apiKey: u.apiKey, timeoutMs: u.timeoutMs });
  return u.baseUrl ? createOpenAiCompatibleUpstream({ baseUrl: u.baseUrl, apiKey: u.apiKey, timeoutMs: u.timeoutMs }) : createMockUpstream();
}

/**
 * Refuses to start, rather than start half-working, when the key is missing or
 * wrong, when mock answers would be sold on mainnet, or when the payment
 * memory is in use by another process.
 */
export async function startProvider(config: ProviderConfig, options: { log?: (event: Record<string, unknown>) => void; chain?: ProviderChain; host?: string } = {}): Promise<StartResult> {
  const key = loadProviderKey({ keypairPath: config.keypairPath, wallet: config.wallet });
  if (!key.ok) return { ok: false, message: key.message };
  if (config.upstream.mock && config.network === "solana-mainnet-beta") return { ok: false, message: "mock answers cannot be sold on mainnet: set upstream.mock to false" };
  let replayStore: FileReplayStore;
  try {
    replayStore = new FileReplayStore(config.replayFile);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "the payment memory file could not be opened" };
  }
  // Settles sent but not yet known to land are kept beside the payment memory, under the same lock.
  let pendingSettles: FilePendingSettleStore;
  try {
    pendingSettles = new FilePendingSettleStore(join(dirname(config.replayFile), "pending-settles.jsonl"));
  } catch (error) {
    replayStore.close();
    return { ok: false, message: error instanceof Error ? `pending settles: ${error.message}` : "the pending settle file could not be opened" };
  }
  // Sessions are kept beside the payment memory, whose lock already keeps a second process out.
  let sessionStore: FileSessionStore | undefined;
  let sessions: MeteredSessionLedger | undefined;
  if (config.sessions.enabled) {
    try {
      sessionStore = new FileSessionStore(config.sessions.file);
      sessions = new MeteredSessionLedger(tokenTerms(config.terms), sessionStore);
      const restored = await sessions.restore();
      if (restored > 0) options.log?.({ event: "sessions_restored", count: restored });
    } catch (error) {
      sessionStore?.close();
      pendingSettles.close();
      replayStore.close();
      return { ok: false, message: error instanceof Error ? `sessions: ${error.message}` : "the session file could not be opened" };
    }
  }
  const chain = options.chain ?? createProviderChain(config.rpcUrl, key.key.keypair);
  let budgetSlices: FileBudgetSliceStore | undefined;
  try {
    if (config.budgets.enabled) budgetSlices = new FileBudgetSliceStore(config.budgets.file);
  } catch (error) {
    sessionStore?.close();
    pendingSettles.close();
    replayStore.close();
    return { ok: false, message: error instanceof Error ? `budgets: ${error.message}` : "the budget file could not be opened" };
  }
  // A media provider: jobs stand where the chat model would, and their files are served from this machine.
  let media: MediaDesk | undefined;
  try {
    if (config.media) media = createMediaDesk({ media: config.media, publicUrl: config.publicUrl, ...(options.log ? { log: options.log } : {}) });
  } catch (error) {
    sessionStore?.close();
    budgetSlices?.close();
    pendingSettles.close();
    replayStore.close();
    return { ok: false, message: error instanceof Error ? `media: ${error.message}` : "the media results folder could not be opened" };
  }
  // Standard x402 `exact` payments, only when switched on: the reference facilitator runs here with this wallet as fee payer.
  let exact: { settler: ExactSettler; journal: FileExactJournal } | undefined;
  if (config.exact.enabled) {
    try {
      const journal = new FileExactJournal(config.exact.file);
      const settler = await referenceExactSettler({ secretKey: key.key.keypair.secretKey, rpcUrl: config.rpcUrl, caip2: solanaCaip2(config.genesisHash ?? SOLANA_GENESIS_HASHES[config.network]) });
      exact = { settler, journal };
    } catch (error) {
      sessionStore?.close();
      budgetSlices?.close();
      pendingSettles.close();
      replayStore.close();
      return { ok: false, message: error instanceof Error ? `payments.exact: ${error.message}` : "standard exact payments could not be set up" };
    }
  }
  // MPP charge payments, only when switched on: pay-kit's server code runs here with this wallet as fee payer.
  let mppCharge: MppChargeDesk | undefined;
  let directJournal: FileExactJournal | undefined = exact?.journal;
  if (config.mppCharge.enabled) {
    try {
      const network = config.network === "solana-mainnet-beta" ? "mainnet" : "devnet";
      directJournal ??= new FileExactJournal(config.exact.file);
      const connection = new Connection(config.rpcUrl, "confirmed");
      const signatureStatus = async (signature: string): Promise<MppSignatureStatus> => {
        const status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
        if (!status) return "missing";
        if (status.err) return "failed";
        // Not yet confirmed counts as not seen: it is looked at again.
        return status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized" ? "landed" : "missing";
      };
      mppCharge = await referenceMppChargeDesk({ secretKey: key.key.keypair.secretKey, rpcUrl: config.rpcUrl, network, publicUrl: config.publicUrl, signatureStatus, offerSeconds: EXACT_OFFER_SECONDS });
    } catch (error) {
      sessionStore?.close();
      budgetSlices?.close();
      pendingSettles.close();
      replayStore.close();
      return { ok: false, message: error instanceof Error ? `payments.mppCharge: ${error.message}` : "MPP charge payments could not be set up" };
    }
  }
  // Standard x402 `upto` payments, only when switched on: the reference facilitator checks and sends each channel open, with this wallet as fee payer.
  let upto: { desk: UptoDesk; journal: FileUptoJournal } | undefined;
  if (config.upto.enabled) {
    try {
      const journal = new FileUptoJournal(config.upto.file);
      // A channel is offered for the longest paid call (the model's time limit, or a media provider's one-call job limit) plus three minutes. The facilitator refuses a longer one.
      const desk = await referenceUptoDesk({ secretKey: key.key.keypair.secretKey, rpcUrl: config.rpcUrl, caip2: solanaCaip2(config.genesisHash ?? SOLANA_GENESIS_HASHES[config.network]), maxChannelLifetimeSeconds: Math.ceil(paidCallTimeoutMs(config) / 1000) + 240 });
      upto = { desk, journal };
    } catch (error) {
      sessionStore?.close();
      budgetSlices?.close();
      pendingSettles.close();
      replayStore.close();
      return { ok: false, message: error instanceof Error ? `payments.upto: ${error.message}` : "standard upto payments could not be set up" };
    }
  }
  const handler = createProviderHandler(config, { chain, upstream: media?.upstream ?? upstreamFor(config), ...(media ? { media } : {}), replayStore, pendingSettles, ...(sessions ? { sessions } : {}), ...(budgetSlices ? { budgetSlices } : {}), ...(exact ? { exact: exact.settler } : {}), ...(directJournal ? { exactJournal: directJournal } : {}), ...(mppCharge ? { mppCharge } : {}), ...(upto ? { upto: upto.desk, uptoJournal: upto.journal } : {}), signMessage: key.key.signMessage, log: options.log });
  // An exact payment taken before a stop and never answered goes back to its payer.
  if (exact || mppCharge) void handler.refundUnservedExact().then((done) => { if (done.length > 0) options.log?.({ event: "exact_unserved_refunds", done }); }).catch(() => undefined);
  // A channel left open by a stop is closed at zero, so its buyer has the deposit back; a claim that was signed is looked up.
  if (upto) void handler.sweepUpto().then((done) => { if (done.length > 0) options.log?.({ event: "upto_channels_swept", done }); }).catch(() => undefined);
  const server = serve(handler, config.publicUrl);
  // Settles idle sessions, closing ones, and any near its refund window, including those restored above,
  // and looks again at single-call settles whose outcome was not known.
  let sweeping = false;
  const sweep = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    Promise.all([handler.settleDueSessions().catch(() => undefined), handler.settleDueBudgets().catch(() => undefined), handler.reconcileExact().catch(() => undefined), handler.sweepUpto().catch(() => undefined)]).finally(() => {
      sweeping = false;
    });
  }, SESSION_SWEEP_MS);
  sweep.unref();
  // Results past media.results.keepHours are deleted even when no buyer calls.
  const mediaSweep = media ? setInterval(() => media.sweep(), 10 * 60_000) : undefined;
  mediaSweep?.unref();
  // Off unless upstream.warmUp is set: load the model before buyers arrive, and keep it loaded.
  const warm = config.upstream.warmUp;
  const runWarmUp = () => {
    void handler.warmUp().then((result) => options.log?.({ event: "warm_up", ...result })).catch(() => undefined);
  };
  const keepWarm = warm?.keepWarmMinutes ? setInterval(runWarmUp, warm.keepWarmMinutes * 60_000) : undefined;
  keepWarm?.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, options.host ?? "0.0.0.0", () => resolve());
  }).catch((error: unknown) => {
    clearInterval(sweep);
    if (keepWarm) clearInterval(keepWarm);
    if (mediaSweep) clearInterval(mediaSweep);
    sessionStore?.close();
    budgetSlices?.close();
    pendingSettles.close();
    replayStore.close();
    throw error;
  });
  if (warm?.onStart) runWarmUp();
  return {
    ok: true,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(sweep);
        if (keepWarm) clearInterval(keepWarm);
        if (mediaSweep) clearInterval(mediaSweep);
        server.close(() => {
          sessionStore?.close();
          budgetSlices?.close();
          pendingSettles.close();
          replayStore.close();
          resolve();
        });
      }),
  };
}
