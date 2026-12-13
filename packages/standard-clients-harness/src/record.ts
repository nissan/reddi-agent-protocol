/**
 * Records every HTTP request a client makes while it tries to pay, and in
 * offline mode refuses any request that is not to the provider under test, so
 * a run can never reach a network or move funds.
 */

/** Header names that carry a payment offer, a payment or a payment result, in any of the protocols. */
export const PAYMENT_REQUEST_HEADERS = ["payment-signature", "x-payment", "x402-payment", "authorization", "x402-budget"] as const;
export const PAYMENT_RESPONSE_HEADERS = ["payment-required", "www-authenticate", "x402-request", "payment-response", "x-payment-response", "payment-receipt", "x-reddi-provider-receipt"] as const;

export interface Exchange {
  /** "provider" for the provider under test, otherwise the host that was asked. */
  to: string;
  method: string;
  path: string;
  /** Payment headers the client sent (names only: values can be signatures). */
  sent: string[];
  /** HTTP status, or "blocked" when offline mode refused the request. */
  status: number | "blocked";
  /** Payment headers the provider answered with (names only). */
  received: string[];
}

export interface Recorder {
  exchanges: Exchange[];
  /** Headers of the provider's last answer, for reading a settlement or a receipt. */
  lastProviderHeaders?: Headers;
  restore(): void;
}

/** `Authorization` counts as a payment only when it uses the MPP `Payment` scheme. */
function sentPaymentHeaders(headers: Headers): string[] {
  return PAYMENT_REQUEST_HEADERS.filter((name) => {
    const value = headers.get(name);
    if (value === null) return false;
    return name !== "authorization" || /^payment\s/i.test(value);
  });
}

const realFetch = globalThis.fetch.bind(globalThis);
let current: typeof globalThis.fetch = realFetch;
/**
 * Installed once, when this module loads, and before any client module: some
 * clients keep the global `fetch` they find when they are loaded, so a
 * recorder put in later would never see their requests. `clients.ts` imports
 * this module first for that reason.
 */
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => current(input, init);

/** Records every request made through the global `fetch` until `restore()` is called. */
export function recordFetch(providerOrigin: string, options: { offline: boolean }): Recorder {
  const recorder: Recorder = {
    exchanges: [],
    restore: () => {
      current = realFetch;
    },
  };
  current = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const toProvider = url.origin === providerOrigin;
    const exchange: Exchange = { to: toProvider ? "provider" : url.host, method: request.method, path: toProvider ? url.pathname : "", sent: toProvider ? sentPaymentHeaders(request.headers) : [], status: "blocked", received: [] };
    recorder.exchanges.push(exchange);
    if (!toProvider && options.offline) throw new Error(`offline run: a request to ${url.host} was refused`);
    const response = await realFetch(request);
    exchange.status = response.status;
    if (toProvider) {
      exchange.received = PAYMENT_RESPONSE_HEADERS.filter((name) => response.headers.has(name));
      recorder.lastProviderHeaders = response.headers;
    }
    return response;
  };
  return recorder;
}
