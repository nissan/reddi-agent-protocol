/**
 * Standard x402 `exact` payments (#1429): a buyer with an unmodified x402
 * client pays a fixed price for one call with a plain token transfer, and the
 * provider sponsors the transaction's network fee. It is not RAP escrow: there
 * is no lock, no refund of unused tokens, no judge and no rating.
 *
 * This file holds what the handler needs that is not HTTP: the offer, the memo
 * that ties a payment to one request, the record of payments taken, and the
 * settler. The checks on the buyer's transaction (fee payer in no instruction,
 * signer set, one matching transfer a leg, memo, compute budget, simulation)
 * are the reference facilitator's from `@x402/svm`; the kit does not write its
 * own.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { X402V2Requirements } from "@redditech/x402-solana";

/** The standard scheme name. */
export const EXACT_SCHEME = "exact";

/** The exact versions of the standard packages the settler loads. The kit's package.json pins the same. */
export const EXACT_REFERENCE_VERSION = "2.34.0";

/** How long an offer can be paid, in seconds. Shorter than a blockhash lives, so a paid call is settled while its transaction can still land. */
export const EXACT_OFFER_SECONDS = 60;

const MEMO_PREFIX = "rap1";
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

export interface ExactPaymentPayload {
  x402Version: number;
  accepted: X402V2Requirements;
  payload: Record<string, unknown>;
  resource?: unknown;
}

/** `detail` is the verifier's own explanation, for the provider's log only. */
export type ExactVerdict = { ok: true; payer: string } | { ok: false; reason: string; detail?: string };
export type ExactSettled =
  | { ok: true; transaction: string; payer: string }
  /**
   * `landed: false` only when the transaction is known not to have moved money.
   * `sent` is whether it reached the network, where the provider pays its fee
   * even when it fails.
   */
  | { ok: false; reason: string; landed: false | "unknown"; sent: boolean; transaction?: string };

/** The reference facilitator's word for a transaction it sent and has not yet seen confirmed. */
export const EXACT_SETTLEMENT_PENDING = "settlement_pending";

/** What takes the buyer's signed transaction: checks it, then signs as fee payer, sends it and waits for it to land. */
export interface ExactSettler {
  /** The account that pays the network fee, and the transaction versions accepted. */
  terms(): { feePayer: string; transactionVersions?: readonly number[] };
  /** Read only. Never signs or sends. */
  verify(payment: ExactPaymentPayload, requirements: X402V2Requirements): Promise<ExactVerdict>;
  /**
   * Sends the payment and waits for it. Called again with the same payment
   * after an answer of `landed: "unknown"`, it does not send a second time: it
   * looks again at the transaction it already sent.
   */
  settle(payment: ExactPaymentPayload, requirements: X402V2Requirements): Promise<ExactSettled>;
}

/**
 * The reference `exact` facilitator from `@x402/svm`, run in this process with
 * the provider wallet as fee payer. Path 1 only (no smart-wallet programs), one
 * split leg at most, no account creation paid for anyone.
 */
export async function referenceExactSettler(input: { secretKey: Uint8Array; rpcUrl: string; caip2: string; pendingRetries?: number; pendingWaitMs?: number }): Promise<ExactSettler> {
  const pendingRetries = input.pendingRetries ?? 6;
  const pendingWaitMs = input.pendingWaitMs ?? 2_500;
  const [{ createKeyPairSignerFromBytes }, { x402Facilitator }, { toFacilitatorSvmSigner }, { ExactSvmScheme }] = await Promise.all([
    import("@solana/kit"),
    import("@x402/core/facilitator"),
    import("@x402/svm"),
    import("@x402/svm/exact/facilitator"),
  ]);
  const signer = await createKeyPairSignerFromBytes(input.secretKey);
  const facilitator = new x402Facilitator();
  type Network = Parameters<typeof facilitator.register>[0];
  facilitator.register(input.caip2 as Network, new ExactSvmScheme(toFacilitatorSvmSigner(signer, { defaultRpcUrl: input.rpcUrl }), undefined, { maxSplits: 1 }));
  const kind = facilitator.getSupported().kinds.find((k: { scheme: string; network: string; x402Version: number }) => k.scheme === EXACT_SCHEME && k.network === input.caip2 && k.x402Version === 2);
  const extra = (kind?.extra ?? {}) as { feePayer?: unknown; transactionVersions?: unknown };
  if (typeof extra.feePayer !== "string" || extra.feePayer !== signer.address) throw new Error("the exact facilitator did not name the provider wallet as fee payer");
  const transactionVersions = Array.isArray(extra.transactionVersions) ? extra.transactionVersions.filter((v): v is number => v === 0 || v === 1) : undefined;
  type Payload = Parameters<typeof facilitator.verify>[0];
  type Requirements = Parameters<typeof facilitator.verify>[1];
  return {
    terms: () => ({ feePayer: signer.address, ...(transactionVersions ? { transactionVersions } : {}) }),
    async verify(payment, requirements) {
      try {
        const result = await facilitator.verify(payment as unknown as Payload, requirements as unknown as Requirements);
        if (result.isValid && typeof result.payer === "string") return { ok: true, payer: result.payer };
        const detail = (result as { invalidMessage?: unknown }).invalidMessage;
        return { ok: false, reason: typeof result.invalidReason === "string" ? result.invalidReason : "payment_invalid", ...(typeof detail === "string" ? { detail: detail.slice(0, 300) } : {}) };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message.slice(0, 200) : "payment_invalid" };
      }
    },
    async settle(payment, requirements) {
      let last: ExactSettled = { ok: false, reason: "settle_failed", landed: "unknown", sent: true };
      // A transaction sent and not yet seen confirmed is looked at again a few times before the call is given up on:
      // the facilitator keeps its signature and waits on that same transaction, it does not send another.
      for (let attempt = 0; attempt <= pendingRetries; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, pendingWaitMs));
        try {
          const result = await facilitator.settle(payment as unknown as Payload, requirements as unknown as Requirements);
          if (result.success && typeof result.transaction === "string" && result.transaction.length > 0 && typeof result.payer === "string") return { ok: true, transaction: result.transaction, payer: result.payer };
          const reason = typeof result.errorReason === "string" ? result.errorReason : "settle_failed";
          const transaction = typeof result.transaction === "string" && result.transaction.length > 0 ? result.transaction : undefined;
          const message = (result as { errorMessage?: unknown }).errorMessage;
          // No signature: it was refused or could not be sent, and never reached the network.
          if (!transaction) return { ok: false, reason, landed: false, sent: false };
          const pending = reason === EXACT_SETTLEMENT_PENDING || (typeof message === "string" && message.startsWith(EXACT_SETTLEMENT_PENDING));
          // Sent and failed on chain: nothing moved, and the provider paid the network fee.
          if (!pending) return { ok: false, reason, landed: false, sent: true, transaction };
          last = { ok: false, reason: EXACT_SETTLEMENT_PENDING, landed: "unknown", sent: true, transaction };
        } catch (error) {
          // Thrown mid-send: it may have been broadcast.
          return { ok: false, reason: error instanceof Error ? error.message.slice(0, 200) : "settle_failed", landed: "unknown", sent: true };
        }
      }
      return last;
    },
  };
}

/** What an `exact` offer for one request states. All amounts are base units. */
export interface ExactTerms {
  caip2: string;
  mint: string;
  payTo: string;
  amount: bigint;
  fee: bigint;
  treasury: string;
  feePayer: string;
  transactionVersions?: readonly number[];
}

/**
 * Memos that tie a payment to one request without keeping a record of every
 * offer made: `rap1:` and 22 bytes in base64url (expiry in seconds, a nonce,
 * and a mac). The mac is this process's, over the request's body hash, the
 * expiry, the nonce and the terms, so a memo is good only for the request and
 * the price it was issued for, until it expires. A restart forgets the key:
 * offers made before it are refused and the buyer is quoted again.
 *
 * It is kept short on purpose. The standard client gives its transaction a
 * tight compute limit, and the Memo program's cost grows with the memo: a memo
 * of about 100 bytes made a stock client's payment fail in simulation on
 * devnet (13 December 2026), where one of 35 bytes passes.
 */
export class ExactMemos {
  private readonly key = randomBytes(32);
  /** Memos that paid or are paying a call, kept until they expire. */
  private readonly spent = new Map<string, number>();

  private mac(bodyHash: string, head: Buffer, terms: ExactTerms): Buffer {
    return createHmac("sha256", this.key)
      .update([bodyHash, head.toString("hex"), terms.caip2, terms.mint, terms.payTo, terms.amount, terms.fee, terms.treasury, terms.feePayer].join("|"))
      .digest()
      .subarray(0, 12);
  }

  issue(bodyHash: string, terms: ExactTerms, nowMs: number): string {
    const head = Buffer.alloc(10);
    head.writeUInt32BE(Math.floor(nowMs / 1000) + EXACT_OFFER_SECONDS, 0);
    randomBytes(6).copy(head, 4);
    return `${MEMO_PREFIX}:${Buffer.concat([head, this.mac(bodyHash, head, terms)]).toString("base64url")}`;
  }

  private static expiryMs(memo: string): number | undefined {
    if (!memo.startsWith(`${MEMO_PREFIX}:`) || !/^[A-Za-z0-9_-]{30}$/.test(memo.slice(MEMO_PREFIX.length + 1))) return undefined;
    const bytes = Buffer.from(memo.slice(MEMO_PREFIX.length + 1), "base64url");
    return bytes.length === 22 ? bytes.readUInt32BE(0) * 1000 : undefined;
  }

  /** Whether this kit issued the memo for this request at these terms, and it can still be paid. */
  check(memo: unknown, bodyHash: string, terms: ExactTerms, nowMs: number): { ok: true } | { ok: false; reason: "memo_unknown" | "memo_expired" | "memo_spent" } {
    if (typeof memo !== "string") return { ok: false, reason: "memo_unknown" };
    const expiryMs = ExactMemos.expiryMs(memo);
    if (expiryMs === undefined) return { ok: false, reason: "memo_unknown" };
    const bytes = Buffer.from(memo.slice(MEMO_PREFIX.length + 1), "base64url");
    if (!timingSafeEqual(this.mac(bodyHash, bytes.subarray(0, 10), terms), bytes.subarray(10))) return { ok: false, reason: "memo_unknown" };
    if (expiryMs <= nowMs) return { ok: false, reason: "memo_expired" };
    if (this.spent.has(memo)) return { ok: false, reason: "memo_spent" };
    return { ok: true };
  }

  /** Takes the memo for one payment. False when another request already holds it. */
  claim(memo: string, nowMs: number): boolean {
    for (const [seen, expiresMs] of this.spent) if (expiresMs <= nowMs) this.spent.delete(seen);
    if (this.spent.has(memo)) return false;
    this.spent.set(memo, ExactMemos.expiryMs(memo) ?? nowMs + EXACT_OFFER_SECONDS * 1000);
    return true;
  }

  /** Gives a memo back, only when its payment is known not to have moved money. */
  release(memo: string): void {
    this.spent.delete(memo);
  }
}

/** The `exact` entry of a `PAYMENT-REQUIRED`, as the standard client reads it. */
export function exactRequirements(terms: ExactTerms, memo: string): X402V2Requirements {
  return {
    scheme: EXACT_SCHEME,
    network: terms.caip2,
    amount: terms.amount.toString(),
    asset: terms.mint,
    payTo: terms.payTo,
    maxTimeoutSeconds: EXACT_OFFER_SECONDS,
    extra: {
      feePayer: terms.feePayer,
      memo,
      ...(terms.transactionVersions ? { transactionVersions: [...terms.transactionVersions] } : {}),
      // The RAP fee, taken out of the amount in the same transaction. A leg of zero is not a valid split.
      ...(terms.fee > 0n ? { splits: [{ payTo: terms.treasury, amount: terms.fee.toString(), memo: "RAP fee" }] } : {}),
      // What this way of paying does not have.
      rap: { rail: "x402-exact", refundOfUnusedTokens: false, judge: false, rating: false },
    },
  };
}

/** One payment taken, as the journal keeps it. */
export interface ExactPaymentRecord {
  memo: string;
  payer: string;
  /** Base units the buyer paid in all. */
  amount: string;
  mint: string;
  transaction: string;
  /**
   * `paid`: taken, call not finished. `served`: answered. `refunded`: sent
   * back. `owed`: a refund could not be sent. `unconfirmed`: sent, never seen
   * to land, call not run. `void`: an unconfirmed one that did not land.
   */
  status: "paid" | "served" | "refunded" | "owed" | "unconfirmed" | "void";
  refundTransaction?: string;
  /** The rail the payment came by, when it is not `x402-exact` (`mpp-charge`). */
  rail?: string;
  atMs: number;
}

/** Where payments taken are written before the model runs, so one taken and not served can be refunded. */
export interface ExactJournal {
  record(entry: ExactPaymentRecord): Promise<void> | void;
  /** Payments still `paid`, `owed` or `unconfirmed`: taken or possibly taken, never answered, not yet sent back. */
  unfinished(): Promise<ExactPaymentRecord[]> | ExactPaymentRecord[];
}

function latestByMemo(entries: readonly ExactPaymentRecord[]): ExactPaymentRecord[] {
  const latest = new Map<string, ExactPaymentRecord>();
  for (const entry of entries) latest.set(entry.memo, entry);
  return [...latest.values()].filter((entry) => entry.status === "paid" || entry.status === "owed" || entry.status === "unconfirmed");
}

export class MemoryExactJournal implements ExactJournal {
  private readonly entries: ExactPaymentRecord[] = [];
  record(entry: ExactPaymentRecord): void {
    this.entries.push(entry);
  }
  unfinished(): ExactPaymentRecord[] {
    return latestByMemo(this.entries);
  }
}

/** An append-only file, one JSON line an event. It holds no key and no request text. */
export class FileExactJournal implements ExactJournal {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    // Fails here, at start, when the file cannot be written.
    appendFileSync(path, "", { mode: 0o600 });
  }
  record(entry: ExactPaymentRecord): void {
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }
  unfinished(): ExactPaymentRecord[] {
    if (!existsSync(this.path)) return [];
    const entries: ExactPaymentRecord[] = [];
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const entry = JSON.parse(line) as ExactPaymentRecord;
        if (typeof entry.memo === "string" && typeof entry.payer === "string" && typeof entry.amount === "string" && typeof entry.mint === "string" && typeof entry.status === "string") entries.push(entry);
      } catch {
        // A torn last line from a crash: the events before it stand.
      }
    }
    return latestByMemo(entries);
  }
}

function associatedTokenAccount(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM)[0];
}

/** `TransferChecked` of the whole amount from the provider's token account back to the payer's. */
export function exactRefundInstruction(input: { provider: PublicKey; payer: PublicKey; mint: PublicKey; tokenProgram: PublicKey; decimals: number; amount: bigint }): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(12, 0);
  data.writeBigUInt64LE(input.amount, 1);
  data.writeUInt8(input.decimals, 9);
  return new TransactionInstruction({
    programId: input.tokenProgram,
    keys: [
      { pubkey: associatedTokenAccount(input.provider, input.mint, input.tokenProgram), isSigner: false, isWritable: true },
      { pubkey: input.mint, isSigner: false, isWritable: false },
      { pubkey: associatedTokenAccount(input.payer, input.mint, input.tokenProgram), isSigner: false, isWritable: true },
      { pubkey: input.provider, isSigner: true, isWritable: false },
    ],
    data,
  });
}

/**
 * Stops offering `exact` for the rest of an hour once too many sponsored
 * transactions failed in it: each one costs the provider a network fee, and
 * that is the only thing a buyer can make this provider spend.
 */
export class ExactFailureBrake {
  private failures: number[] = [];
  constructor(private readonly maxPerHour: number) {}
  note(nowMs: number): void {
    this.failures.push(nowMs);
  }
  tripped(nowMs: number): boolean {
    this.failures = this.failures.filter((at) => nowMs - at < 3_600_000);
    return this.failures.length >= this.maxPerHour;
  }
}

/** Reads a `PAYMENT-SIGNATURE` value far enough to tell which scheme it pays with. Undefined when it is not readable JSON. */
export function peekPaymentScheme(value: string): string | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8")) as { accepted?: { scheme?: unknown } } | null;
    return typeof parsed?.accepted?.scheme === "string" ? parsed.accepted.scheme : undefined;
  } catch {
    return undefined;
  }
}

/** The whole `PAYMENT-SIGNATURE` of an `exact` payment, shape checked. The transaction inside is the settler's to judge. */
export function readExactPayment(value: string, maxChars: number): ExactPaymentPayload | undefined {
  if (value.length > maxChars) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8")) as Partial<ExactPaymentPayload> | null;
    if (!parsed || typeof parsed !== "object" || parsed.x402Version !== 2) return undefined;
    const accepted = parsed.accepted as Partial<X402V2Requirements> | undefined;
    if (!accepted || typeof accepted !== "object" || accepted.scheme !== EXACT_SCHEME) return undefined;
    const payload = parsed.payload;
    if (!payload || typeof payload !== "object" || typeof (payload as { transaction?: unknown }).transaction !== "string") return undefined;
    return parsed as ExactPaymentPayload;
  } catch {
    return undefined;
  }
}

export const sha256HexOf = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
