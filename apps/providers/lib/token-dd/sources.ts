/**
 * The free, keyless sources behind the token due-diligence brief, ported from
 * Reddi-REDD's independent cross-check (src/verify/sources.ts) and promoted to
 * the main source: no paid market-data key is used.
 *
 * - Jupiter Price API v3 and Tokens API v2 (api.jup.ag; JUPITER_API_KEY is
 *   optional and only raises the keyless rate limit)
 * - DexScreener pools of a token (api.dexscreener.com/token-pairs/v1, keyless)
 * - Solana mainnet JSON-RPC: the mint account, getTokenSupply and
 *   getTokenLargestAccounts. The public RPC rate-limits the holder scan, so a
 *   deployment sets TOKEN_DD_RPC_URL to its own RPC.
 *
 * A source that fails, times out or has no record answers with a non-200
 * status. The pack then reports the figure as not available; it never guesses.
 */
import { createHash } from "node:crypto";
import type { SourceName } from "./types.ts";

export interface SourceResponse {
  source: SourceName;
  /** Path or RPC method, without host or credentials. */
  endpoint: string;
  status: number;
  body: unknown;
  retrievedAt: string;
  digest: string;
  /** Why the call gave no usable body (timeout, HTTP error). */
  error?: string;
}

export interface TokenSources {
  jupiterPrice(mint: string): Promise<SourceResponse>;
  /** Jupiter's token record: name, symbol, circulating supply, holder count. */
  jupiterToken(mint: string): Promise<SourceResponse>;
  dexPairs(mint: string): Promise<SourceResponse>;
  /** The mint account, jsonParsed: decimals, supply, mint and freeze authority. */
  mintAccount(mint: string): Promise<SourceResponse>;
  tokenSupply(mint: string): Promise<SourceResponse>;
  largestAccounts(mint: string): Promise<SourceResponse>;
}

const digestOf = (body: unknown) => createHash("sha256").update(JSON.stringify(body ?? null)).digest("hex");

export interface HttpTokenSourcesOptions {
  rpcUrl: string;
  fetchImpl?: typeof fetch;
  /** Per-call limit; a slow source must not hold a paid call open. */
  timeoutMs?: number;
  /** Limit for getTokenLargestAccounts, which scans every token account of the mint. */
  largestAccountsTimeoutMs?: number;
  /** Pause before the holder scan is tried again after an RPC error (default 1 s). */
  largestAccountsRetryDelayMs?: number;
  jupiterApiKey?: string;
  /** Where an RPC error's detail is logged. Default: a JSON line on stderr. */
  log?: (event: Record<string, unknown>) => void;
}

export const PUBLIC_MAINNET_RPC = "https://api.mainnet-beta.solana.com";

/**
 * What a JSON-RPC error says, for the log: its code and a short, cleaned message. Anything
 * shaped like a URL or a long token is dropped, so an RPC that echoes its own address can never leak the key in it.
 */
export function rpcErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const raw = (error as { message?: unknown } | null)?.message;
  const message = typeof raw === "string"
    ? raw.replace(/\S*(?::\/\/|api-key|apikey)\S*/gi, "").replace(/[A-Za-z0-9_-]{24,}/g, "").replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)
    : "";
  const coded = typeof code === "number" && Number.isSafeInteger(code) ? `RPC error ${code}` : "RPC returned an error";
  return message ? `${coded}: ${message}` : coded;
}

export class HttpTokenSources implements TokenSources {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly opts: HttpTokenSourcesOptions;
  constructor(opts: HttpTokenSourcesOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 6_000;
  }

  private async http(source: SourceName, url: string, endpoint: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<SourceResponse> {
    const retrievedAt = new Date().toISOString();
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
      }, timeoutMs);
    });
    try {
      const { res, text } = await Promise.race([this.fetchImpl(url, { ...init, signal: ctl.signal }).then(async (r) => ({ res: r, text: await r.text() })), expired]);
      let body: unknown = null;
      try {
        body = text ? (JSON.parse(text) as unknown) : null;
      } catch {
        return { source, endpoint, status: res.status, body: null, retrievedAt, digest: digestOf(null), error: "response was not JSON" };
      }
      return { source, endpoint, status: res.status, body, retrievedAt, digest: digestOf(body), ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
    } catch (e) {
      // The cause is not passed on: it can quote the URL, and an RPC URL carries its key.
      const name = e instanceof Error ? e.name : "";
      const error = name === "TimeoutError" || name === "AbortError" ? `no answer within ${timeoutMs} ms` : "request failed";
      return { source, endpoint, status: 0, body: null, retrievedAt, digest: digestOf(null), error };
    } finally {
      clearTimeout(timer);
    }
  }

  private jupiterHeaders(): Record<string, string> {
    return this.opts.jupiterApiKey ? { "x-api-key": this.opts.jupiterApiKey } : {};
  }

  jupiterPrice(mint: string) {
    return this.http("jupiter", `https://api.jup.ag/price/v3?ids=${encodeURIComponent(mint)}`, "/price/v3", { headers: this.jupiterHeaders() });
  }

  jupiterToken(mint: string) {
    return this.http("jupiter-tokens", `https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(mint)}`, "/tokens/v2/search", { headers: this.jupiterHeaders() });
  }

  dexPairs(mint: string) {
    return this.http("dexscreener", `https://api.dexscreener.com/token-pairs/v1/solana/${encodeURIComponent(mint)}`, "/token-pairs/v1/solana/{mint}");
  }

  private async rpc(method: string, params: unknown[], timeoutMs = this.timeoutMs): Promise<SourceResponse> {
    const r = await this.http("solana-rpc", this.opts.rpcUrl, method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, timeoutMs);
    const failure = r.status === 200 ? (r.body as { error?: unknown } | null)?.error : undefined;
    if (!failure) return r;
    // The detail goes to the log, not the evidence: a code in a note is a number a model may repeat, and the checker would withhold that sentence.
    (this.opts.log ?? ((event) => console.warn(JSON.stringify(event))))({ event: "token_dd_rpc_error", method, detail: rpcErrorText(failure) });
    return { ...r, status: 502, error: "RPC returned an error" };
  }

  mintAccount(mint: string) {
    return this.rpc("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
  }
  tokenSupply(mint: string) {
    return this.rpc("getTokenSupply", [mint, { commitment: "confirmed" }]);
  }
  /**
   * The holder scan. An RPC can answer it with a passing error ("account index service overloaded, please try
   * again"), so an RPC error is tried again, up to three attempts inside the one time limit.
   */
  async largestAccounts(mint: string) {
    const limit = this.opts.largestAccountsTimeoutMs ?? 20_000;
    const started = Date.now();
    let last: SourceResponse | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const left = limit - (Date.now() - started);
      if (last && left < 2_000) break;
      if (last) await new Promise((resolve) => setTimeout(resolve, this.opts.largestAccountsRetryDelayMs ?? 1_000));
      last = await this.rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }], Math.max(1_000, limit - (Date.now() - started)));
      if (last.error !== "RPC returned an error") break;
    }
    return last!;
  }
}
