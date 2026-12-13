/**
 * Runs every client row against one provider and says, per row, what
 * happened: paid, refused with a reason, or not understood.
 */
import { CLIENT_ROWS, type ClientContext, type ClientRow } from "./clients.js";
import { recordFetch, type Exchange } from "./record.js";

export type Outcome =
  /** The provider answered the call and stated the payment: a settlement or receipt header came back. */
  | "paid"
  /** The call was answered but nothing came back that proves a payment. Never counted as paid. */
  | "answered-without-proof"
  /** The client sent a payment in its own protocol and the provider refused it. */
  | "refused"
  /**
   * The client read an offer it understood and began to build a payment (it reached for an RPC
   * endpoint or a facilitator), but sent none. In an offline run this is as far as any payment can get.
   */
  | "started-to-pay"
  /** The client found nothing it could pay in the provider's 402: it sent no payment and reached for nothing. */
  | "not-understood";

export interface RowResult {
  id: string;
  client: string;
  pays: string;
  outcome: Outcome;
  /** What the client did, in one line: the status it returned or the error it threw. */
  clientSaid: string;
  exchanges: Exchange[];
  /** Hosts other than the provider the client tried to reach (an RPC endpoint, a facilitator). */
  otherHosts: string[];
  /** Present when paid: what the provider stated about the payment. */
  proof?: { header: string; value: string }[];
}

export interface RunTarget {
  origin: string;
  /** Where the provider lives under that origin, for providers served under a path ("/name"). Default: the root. */
  basePath?: string;
  context: ClientContext;
  offline: boolean;
}

const CALL_BODY = JSON.stringify({ messages: [{ role: "user", content: "Say hello." }], max_tokens: 16 });
const PROOF_HEADERS = ["payment-response", "x-payment-response", "payment-receipt", "x-reddi-provider-receipt"];

/** Replaces what differs between runs (the port, the payer, an offer a client quotes back with the provider's wallet in it) so a recorded line can be compared. */
function steady(text: string, target: RunTarget): string {
  return text.split(`${target.origin}${target.basePath ?? ""}`).join("<provider>").split(target.origin).join("<provider>").split(target.context.signer.address).join("<payer>").split(target.context.rap?.signer.publicKey.toBase58() ?? "<payer>").join("<payer>").split(target.context.rpcUrl).join("<rpc>").replace(/\s*\{"x402Version".*$/s, " (the offer followed)").replace(/\s+/g, " ").trim().slice(0, 300);
}

export async function runRow(row: ClientRow, target: RunTarget): Promise<RowResult> {
  const recorder = recordFetch(target.origin, { offline: target.offline });
  let clientSaid: string;
  let finalStatus: number | undefined;
  try {
    const pay = await row.build(target.context);
    const response = await pay(`${target.origin}${target.basePath ?? ""}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: CALL_BODY });
    finalStatus = response.status;
    clientSaid = `returned HTTP ${response.status}`;
    await response.arrayBuffer();
  } catch (error) {
    clientSaid = `threw: ${steady(error instanceof Error ? error.message : String(error), target)}`;
  } finally {
    recorder.restore();
  }
  const toProvider = recorder.exchanges.filter((exchange) => exchange.to === "provider");
  const sentPayment = toProvider.some((exchange) => exchange.sent.length > 0);
  const proof = PROOF_HEADERS.flatMap((header) => {
    const value = recorder.lastProviderHeaders?.get(header);
    return value ? [{ header, value }] : [];
  });
  let outcome: Outcome;
  if (finalStatus !== undefined && finalStatus >= 200 && finalStatus < 300) outcome = sentPayment && proof.length > 0 ? "paid" : "answered-without-proof";
  else if (sentPayment) outcome = "refused";
  else outcome = recorder.exchanges.some((exchange) => exchange.to !== "provider") ? "started-to-pay" : "not-understood";
  return {
    id: row.id,
    client: row.client,
    pays: row.pays,
    outcome,
    clientSaid,
    exchanges: recorder.exchanges.map((exchange) => (exchange.to === "provider" ? exchange : { ...exchange, to: "other host" })),
    otherHosts: [...new Set(recorder.exchanges.filter((exchange) => exchange.to !== "provider").map((exchange) => (exchange.to === new URL(target.context.rpcUrl).host ? "<rpc>" : exchange.to)))],
    ...(outcome === "paid" ? { proof } : {}),
  };
}

export async function runAll(target: RunTarget, only?: string[]): Promise<RowResult[]> {
  const results: RowResult[] = [];
  // One at a time: the recorder replaces the global fetch.
  for (const row of CLIENT_ROWS) if (!only || only.includes(row.id)) results.push(await runRow(row, target));
  return results;
}
