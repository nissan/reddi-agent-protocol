/**
 * MPP `charge` payments on Solana (#1431): a buyer with an unmodified Machine
 * Payments Protocol client (`@solana/pay-kit`, the `pay` CLI) pays a fixed
 * price for one call with a plain token transfer, and the provider sponsors
 * the transaction's network fee. Like the `exact` rail it is not RAP escrow:
 * no lock, no refund of unused tokens, no judge and no rating.
 *
 * The 402 carries `WWW-Authenticate: Payment`, the buyer answers with
 * `Authorization: Payment`, and the paid answer carries `Payment-Receipt`
 * (draft-solana-charge-00). The checks on the buyer's transaction and the
 * broadcast are `@solana/pay-kit`'s own server code, run in this process; the
 * kit does not write its own. What this file adds is what that code does not
 * do: it ties the payment to one request (the challenge's `externalId` is the
 * kit's memo, which pay-kit requires in the transaction), names the payer, and
 * says after a failure whether the transaction could have moved money.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { ExactSettled, ExactTerms } from "./exact.js";

/** The name of this rail in receipts, logs and the journal. */
export const MPP_CHARGE_RAIL = "mpp-charge";

/** The exact versions the desk loads. The kit's package.json names the same as optional peers. */
export const MPP_PAY_KIT_VERSION = "0.15.1";
export const MPP_MPPX_VERSION = "0.22.14";

/** The longest `Authorization: Payment` value read. A charge credential with one signed transaction is about 2,400 characters. */
export const MPP_MAX_AUTHORIZATION_CHARS = 8_192;

const PAY_KIT_PACKAGE: string = ["@solana", "pay-kit"].join("/");
const MPPX_PACKAGE: string = ["mp", "px"].join("");
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const CONSUMED_KEY_PREFIX = "solana:consumed-signature:";
/** Long past the time a transaction's blockhash can still land it. */
const NEVER_LANDS_AFTER_MS = 5 * 60_000;
const STATE_KEPT_MS = 60 * 60_000;

/** One request's price on this rail, with the memo that ties a payment to it. */
export interface MppChargeQuote {
  terms: ExactTerms;
  memo: string;
  /** The token program of the mint. */
  tokenProgram: string;
  /** Shown to the buyer by its client. */
  description: string;
}

/** What a paid answer carries besides RAP's own receipt: `payment-receipt` and the settlement signature header. */
export type MppSettled = (Extract<ExactSettled, { ok: true }> & { headers: Record<string, string> }) | Extract<ExactSettled, { ok: false }>;

/** What takes an MPP charge credential: checks it, signs as fee payer, sends it and waits for it to land. */
export interface MppChargeDesk {
  /** The account that pays the network fee. */
  terms(): { feePayer: string };
  /** The `WWW-Authenticate` value for one request at these terms. Undefined when it cannot be made now. */
  challenge(quote: MppChargeQuote): Promise<string | undefined>;
  /**
   * Sends the payment and waits for it. Called again with the same credential
   * after an answer of `landed: "unknown"`, it does not send a second time: it
   * looks up the transaction it already sent.
   */
  settle(authorization: string, quote: MppChargeQuote, payer: string): Promise<MppSettled>;
}

/** An MPP charge credential, read without trusting it: what it says it pays, and who signed the transfer. */
export interface MppCredentialView {
  method: string;
  intent: string;
  amount: string;
  currency: string;
  recipient: string;
  externalId: string | undefined;
  /** The owner whose signature moves the tokens. */
  payer: string;
}

export type MppCredentialRead = { ok: true; view: MppCredentialView } | { ok: false; reason: "malformed" | "not_solana_charge" | "push_mode" | "transaction_unreadable" | "lookup_tables" | "no_transfer" | "payers_differ" | "not_own_account" | "payer_not_signer" };

/** True for an `Authorization` header that carries an MPP credential. */
export function isMppAuthorization(value: string | null): value is string {
  return value !== null && /^payment\s/i.test(value);
}

function base64UrlJson(text: string): unknown {
  return JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function associatedTokenAccount(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM)[0];
}

/**
 * Reads a credential far enough to hold it to this provider's own price and to
 * name the payer. The payer is the owner that signs every token transfer in
 * the transaction, paying from its own associated token account, so a refund
 * can go back to where the money came from. Everything else about the
 * transaction is pay-kit's to judge.
 */
export function readMppCredential(authorization: string, expect: { mint: string; tokenProgram: string }): MppCredentialRead {
  if (authorization.length > MPP_MAX_AUTHORIZATION_CHARS) return { ok: false, reason: "malformed" };
  let credential: unknown;
  let request: unknown;
  try {
    credential = base64UrlJson(authorization.replace(/^payment\s+/i, "").trim());
    const challenge = isRecord(credential) ? credential.challenge : undefined;
    const raw = isRecord(challenge) ? challenge.request : undefined;
    request = typeof raw === "string" ? base64UrlJson(raw) : raw;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isRecord(credential) || !isRecord(credential.challenge) || !isRecord(credential.payload) || !isRecord(request)) return { ok: false, reason: "malformed" };
  const { method, intent } = credential.challenge;
  if (method !== "solana" || intent !== "charge") return { ok: false, reason: "not_solana_charge" };
  const { amount, currency, recipient, externalId } = request;
  if (typeof amount !== "string" || typeof currency !== "string" || typeof recipient !== "string" || (externalId !== undefined && typeof externalId !== "string")) return { ok: false, reason: "malformed" };
  // The buyer sent it itself and shows a signature: not taken, since this provider pays the network fee and sends the transaction.
  if (credential.payload.type !== "transaction") return { ok: false, reason: "push_mode" };
  if (typeof credential.payload.transaction !== "string") return { ok: false, reason: "malformed" };

  let transaction: VersionedTransaction;
  try {
    transaction = VersionedTransaction.deserialize(Buffer.from(credential.payload.transaction, "base64"));
  } catch {
    return { ok: false, reason: "transaction_unreadable" };
  }
  const message = transaction.message;
  // Accounts named through a lookup table cannot be read from the transaction alone.
  if (message.addressTableLookups.length > 0) return { ok: false, reason: "lookup_tables" };
  const keys = message.staticAccountKeys;
  const mint = new PublicKey(expect.mint);
  const tokenProgram = new PublicKey(expect.tokenProgram);
  let payer: PublicKey | undefined;
  for (const instruction of message.compiledInstructions) {
    const program = keys[instruction.programIdIndex];
    // `TransferChecked`: source, mint, destination, authority.
    if (!program?.equals(tokenProgram) || instruction.data[0] !== 12 || instruction.accountKeyIndexes.length < 4) continue;
    const [sourceIndex, , , authorityIndex] = instruction.accountKeyIndexes;
    const source = keys[sourceIndex!];
    const authority = keys[authorityIndex!];
    if (!source || !authority) return { ok: false, reason: "transaction_unreadable" };
    if (payer && !payer.equals(authority)) return { ok: false, reason: "payers_differ" };
    if (!message.isAccountSigner(authorityIndex!)) return { ok: false, reason: "payer_not_signer" };
    if (!source.equals(associatedTokenAccount(authority, mint, tokenProgram))) return { ok: false, reason: "not_own_account" };
    payer = authority;
  }
  if (!payer) return { ok: false, reason: "no_transfer" };
  return { ok: true, view: { method, intent, amount, currency, recipient, externalId: externalId as string | undefined, payer: payer.toBase58() } };
}

/** How one sent transaction stands on chain. `missing`: the node has no record of it. */
export type MppSignatureStatus = "landed" | "failed" | "missing";

interface KeptValue {
  value: unknown;
  atMs: number;
}

/**
 * The replay store pay-kit is given. pay-kit writes a transaction's signature
 * here just before it broadcasts it, which is how the desk learns that a
 * transaction was sent and which one: a call that fails with nothing written
 * never reached the network. Kept in memory: a consumed transaction cannot land
 * a second time, so forgetting it at a restart lets nothing be paid twice.
 */
function watchedStore(seen: AsyncLocalStorage<{ signatures: string[] }>, now: () => number) {
  const items = new Map<string, KeptValue>();
  const note = (key: string) => {
    if (key.startsWith(CONSUMED_KEY_PREFIX)) seen.getStore()?.signatures.push(key.slice(CONSUMED_KEY_PREFIX.length));
    if (items.size > 2_000) for (const [k, v] of items) if (now() - v.atMs > STATE_KEPT_MS) items.delete(k);
  };
  return {
    get: async (key: string) => items.get(key)?.value ?? null,
    put: async (key: string, value: unknown) => {
      items.set(key, { value, atMs: now() });
      note(key);
    },
    delete: async (key: string) => {
      items.delete(key);
    },
    update: async <result>(key: string, fn: (current: unknown) => { op: "noop"; result: result } | { op: "set"; value: unknown; result: result } | { op: "delete"; result: result }): Promise<result> => {
      const change = fn(items.get(key)?.value ?? null);
      if (change.op === "set") {
        items.set(key, { value: change.value, atMs: now() });
        note(key);
      } else if (change.op === "delete") items.delete(key);
      return change.result;
    },
  };
}

/** Throws unless the installed package is the version this kit was checked against. */
function requireVersion(name: string, version: string): void {
  let found: string | undefined;
  try {
    // The package's own manifest, found from its entry point: neither package exports `package.json`.
    let dir = fileURLToPath(import.meta.resolve(name));
    for (let i = 0; i < 8 && found === undefined; i += 1) {
      dir = dir.slice(0, Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\")));
      try {
        const manifest = JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as { name?: unknown; version?: unknown };
        if (manifest.name === name && typeof manifest.version === "string") found = manifest.version;
      } catch {
        // Not at the package root yet.
      }
    }
  } catch {
    found = undefined;
  }
  if (found !== version) throw new Error(`MPP charge needs ${name} ${version} installed beside the kit${found ? ` (found ${found})` : ""}: npm install @solana/pay-kit@${MPP_PAY_KIT_VERSION} mppx@${MPP_MPPX_VERSION}`);
}

/** Whether the two optional packages MPP charge runs on are installed at the versions this kit was checked against. */
export function mppPackagesReady(): { ok: true } | { ok: false; message: string } {
  try {
    requireVersion(PAY_KIT_PACKAGE, MPP_PAY_KIT_VERSION);
    requireVersion(MPPX_PACKAGE, MPP_MPPX_VERSION);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "the MPP packages could not be read" };
  }
}

/**
 * pay-kit's MPP server code, run in this process with the provider wallet as
 * recipient and fee payer. Pull mode only, one split leg at most (the RAP fee),
 * no account creation paid for anyone.
 */
export async function referenceMppChargeDesk(input: {
  secretKey: Uint8Array;
  rpcUrl: string;
  network: "devnet" | "mainnet";
  /** The provider's public address, for the challenge's realm and resource. */
  publicUrl: string;
  /** How one signature stands on chain. */
  signatureStatus(signature: string): Promise<MppSignatureStatus>;
  offerSeconds: number;
  now?: () => number;
}): Promise<MppChargeDesk> {
  requireVersion(PAY_KIT_PACKAGE, MPP_PAY_KIT_VERSION);
  requireVersion(MPPX_PACKAGE, MPP_MPPX_VERSION);
  const now = input.now ?? Date.now;
  // The kit's package.json names pay-kit as an optional peer. It is found and loaded at run time, by its file,
  // so a bundler that packs the kit for a host where this rail is off (a serverless app) does not follow it.
  const payKitEntry = import.meta.resolve(PAY_KIT_PACKAGE);
  const payKit = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ payKitEntry)) as {
    createPayKit(config: Record<string, unknown>): Promise<{ requirePayment(request: Request, gate: () => Record<string, unknown>): Promise<Record<string, unknown>> }>;
    Signer: { bytes(secretKey: Uint8Array): Promise<unknown> };
    usd(amount: string, coin: string): unknown;
  };
  const signer = await payKit.Signer.bytes(input.secretKey);
  const feePayer = Keypair.fromSecretKey(input.secretKey).publicKey.toBase58();
  const seen = new AsyncLocalStorage<{ signatures: string[] }>();
  const pay = await payKit.createPayKit({
    network: input.network,
    rpcUrl: input.rpcUrl,
    accept: ["mpp"],
    stablecoins: ["USDC"],
    operator: { signer, feePayer: true },
    replayStore: watchedStore(seen, now),
    mpp: {
      // The key that proves a challenge is this provider's. Derived from the wallet key, so there is no second secret to keep.
      challengeBindingSecret: createHmac("sha256", input.secretKey.subarray(0, 32)).update("reddi.provider-kit.mpp-charge.challenge.v1").digest("hex"),
      expiresIn: input.offerSeconds,
      realm: new URL(input.publicUrl).host,
      html: false,
    },
  });
  const url = `${input.publicUrl.replace(/\/+$/, "")}/v1/chat/completions`;
  /** Base units of a six-decimal stablecoin as the decimal string pay-kit's price takes. */
  const price = (baseUnits: bigint) => payKit.usd(`${baseUnits / 1_000_000n}.${(baseUnits % 1_000_000n).toString().padStart(6, "0")}`, "USDC");
  const gate = (quote: MppChargeQuote) => () => ({
    amount: price(quote.terms.amount),
    // The RAP fee, out of the amount, in the same transaction. A leg of zero is not a valid split.
    ...(quote.terms.fee > 0n ? { feeWithin: { [quote.terms.treasury]: { price: price(quote.terms.fee), memo: "RAP fee" } } } : {}),
    description: quote.description.slice(0, 256),
    externalId: quote.memo,
  });
  /** Credentials whose transaction was sent, by credential: the signature and when it was first sent. */
  const sent = new Map<string, { signature: string; atMs: number }>();
  const lookUp = async (held: { signature: string; atMs: number }, payer: string): Promise<MppSettled> => {
    const status = await input.signatureStatus(held.signature).catch((): undefined => undefined);
    if (status === "landed") return { ok: true, transaction: held.signature, payer, headers: {} };
    // Failed on chain: nothing moved, and the provider paid the network fee.
    if (status === "failed") return { ok: false, reason: "transaction_failed", landed: false, sent: true, transaction: held.signature };
    if (status === "missing" && now() - held.atMs > NEVER_LANDS_AFTER_MS) return { ok: false, reason: "transaction_expired", landed: false, sent: true, transaction: held.signature };
    return { ok: false, reason: "settlement_pending", landed: "unknown", sent: true, transaction: held.signature };
  };
  return {
    terms: () => ({ feePayer }),
    async challenge(quote) {
      try {
        const result = await pay.requirePayment(new Request(url, { method: "POST" }), gate(quote));
        const response = result.response;
        return result.status === 402 && response instanceof Response ? (response.headers.get("www-authenticate") ?? undefined) : undefined;
      } catch {
        return undefined;
      }
    },
    async settle(authorization, quote, payer) {
      for (const [key, held] of sent) if (now() - held.atMs > STATE_KEPT_MS) sent.delete(key);
      const before = sent.get(authorization);
      // Sent before: looked up, never sent again.
      if (before) return lookUp(before, payer);
      const watch = { signatures: [] as string[] };
      let result: Record<string, unknown> | undefined;
      let thrown: unknown;
      try {
        result = await seen.run(watch, () => pay.requirePayment(new Request(url, { method: "POST", headers: { authorization } }), gate(quote)));
      } catch (error) {
        thrown = error;
      }
      const signature = watch.signatures[0];
      if (signature) sent.set(authorization, { signature, atMs: now() });
      if (result?.status === 200) {
        const payment = result.payment as { transaction?: unknown; settlementHeaders?: unknown } | undefined;
        const transaction = typeof payment?.transaction === "string" && payment.transaction.length > 0 ? payment.transaction : signature;
        const headers: Record<string, string> = {};
        if (isRecord(payment?.settlementHeaders)) for (const [name, value] of Object.entries(payment.settlementHeaders)) if (typeof value === "string") headers[name.toLowerCase()] = value;
        if (transaction) return { ok: true, transaction, payer, headers };
        // Granted with no transaction named: nothing to hold the payment to.
        return { ok: false, reason: "no_transaction_named", landed: "unknown", sent: true };
      }
      let reason = thrown instanceof Error ? thrown.message : "payment_invalid";
      if (result && result.response instanceof Response) {
        const problem = (await result.response.clone().json().catch(() => undefined)) as { code?: unknown; detail?: unknown } | undefined;
        reason = typeof problem?.detail === "string" ? problem.detail : typeof problem?.code === "string" ? problem.code : "payment_invalid";
      }
      reason = reason.slice(0, 200);
      // Nothing was written for this call: it was refused before any broadcast and never reached the network.
      if (!signature) return { ok: false, reason, landed: false, sent: false };
      const looked = await lookUp({ signature, atMs: now() }, payer);
      // It landed although pay-kit gave up on it. Reported as not yet known, so the call does not run without pay-kit's own receipt; the next look sends it back.
      if (looked.ok) return { ok: false, reason: "settlement_pending", landed: "unknown", sent: true, transaction: signature };
      return looked.reason === "settlement_pending" ? looked : { ...looked, reason };
    },
  };
}
