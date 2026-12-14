/**
 * Standard x402 `upto` payments (#1479): a buyer with an unmodified x402
 * client opens a payment channel for the most a call can cost, and after the
 * call the provider claims only what it used; the rest goes back to the buyer
 * in the same transaction. It is not RAP escrow: no judge, no rating, no
 * delivery check.
 *
 * The buyer's open is checked and sent by the reference facilitator from
 * `@x402/svm`. The claim is the kit's own transaction, because it also carries
 * RAP's fee: `settle_and_seal`, `distribute`, then a transfer of the fee from
 * the provider's token account to the treasury. A transaction lands whole or
 * not at all, so the provider is never paid from a channel without the fee.
 *
 * The provider wallet holds every seat of a channel: it pays the open's
 * network fee and the channel's rent, it is the payee that seals it, and it is
 * the one recipient. Vouchers are signed by a key derived from the wallet key
 * and the request, so a channel opened for one request cannot pay another.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { X402V2Requirements } from "@redditech/x402-solana";
import type { ProviderChain } from "./chain.js";
import { exactRefundInstruction, type ExactSettled, type ExactVerdict, EXACT_SETTLEMENT_PENDING } from "./exact.js";
import { CHANNEL_OPEN_SLOT_WINDOW, CHANNEL_STATUS_OPEN, PAYMENT_CHANNELS_PROGRAM, channelTreasuryOwner, distributeInstruction, readChannelAccount, reclaimInstruction, settleAndSealInstructions, voucherMessage, voucherSigner } from "./upto-channel.js";

export const UPTO_SCHEME = "upto";
export const UPTO_RAIL = "x402-upto";
/** The exact version of `@x402/svm` the desk loads and the encoders were checked against. */
export const UPTO_REFERENCE_VERSION = "2.34.0";
/** How long a buyer who gets no answer must wait before taking its deposit back by itself. The scheme's floor. */
export const UPTO_WITHDRAW_DELAY_SECONDS = 900;
/** Offers are grouped by this many seconds; a payment answers an offer from this group or the two before it. */
export const UPTO_OFFER_BUCKET_SECONDS = 60;
export const UPTO_OFFER_BUCKETS_BACK = 2;
/** Rent reclaims sent in one transaction. */
export const UPTO_RECLAIMS_PER_TRANSACTION = 8;

export interface UptoPaymentPayload {
  x402Version: number;
  accepted: X402V2Requirements;
  payload: Record<string, unknown>;
  resource?: unknown;
}

/** What an `upto` offer for one request states. Amounts are base units. */
export interface UptoTerms {
  caip2: string;
  mint: string;
  tokenProgram: string;
  payTo: string;
  /** The most the call can cost: what the buyer deposits. */
  ceiling: bigint;
  feePayer: string;
  transactionVersions?: readonly number[];
  /** Seconds from the offer within which the call must be opened, answered and claimed. */
  lifetimeSeconds: number;
}

/** The provider's side of the scheme that needs the wallet key: the reference checks of the open, and voucher keys. */
export interface UptoDesk {
  terms(): { feePayer: string; transactionVersions?: readonly number[] };
  /** The voucher key for one request's offers in one time group. */
  voucherKey(bodyHash: string, bucket: number): { address: string; sign(message: Uint8Array): Uint8Array };
  /** Read only. Never signs or sends. */
  verify(payment: UptoPaymentPayload, requirements: X402V2Requirements): Promise<ExactVerdict>;
  /** Signs the buyer's open as fee payer, sends it and waits for it. Called again after `landed: "unknown"`, it looks at the one it sent. */
  open(payment: UptoPaymentPayload, requirements: X402V2Requirements): Promise<ExactSettled>;
}

export const uptoBucket = (nowMs: number): number => Math.floor(nowMs / (UPTO_OFFER_BUCKET_SECONDS * 1000));

/** The `upto` entry of a `PAYMENT-REQUIRED`, as the standard client reads it. */
export function uptoRequirements(terms: UptoTerms, receiverAuthorizer: string): X402V2Requirements {
  return {
    scheme: UPTO_SCHEME,
    network: terms.caip2,
    amount: terms.ceiling.toString(),
    asset: terms.mint,
    payTo: terms.payTo,
    maxTimeoutSeconds: terms.lifetimeSeconds,
    extra: {
      feePayer: terms.feePayer,
      ...(terms.transactionVersions ? { transactionVersions: [...terms.transactionVersions] } : {}),
      receiverAuthorizer,
      withdrawDelay: UPTO_WITHDRAW_DELAY_SECONDS,
      tokenProgram: terms.tokenProgram,
      paymentFlow: "escrow",
      // What this way of paying has and does not have.
      rap: { rail: UPTO_RAIL, refundOfUnusedTokens: true, judge: false, rating: false },
    },
  };
}

/** What the kit reads from the buyer's payment before the reference facilitator judges the open inside it. */
export interface UptoPaymentView {
  channel: string;
  payer: string;
  authorizedSigner: string;
  expiresAt: number;
  openSlot: string;
  maxAmount: string;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined);
const isKey = (value: string | undefined): value is string => {
  if (!value) return false;
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
};

/** The whole `PAYMENT-SIGNATURE` of an `upto` payment, shape checked. A payment that already names a voucher or a step is refused: those are the provider's to add. */
export function readUptoPayment(value: string, maxChars: number): { payment: UptoPaymentPayload; view: UptoPaymentView } | undefined {
  if (value.length > maxChars) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8")) as Partial<UptoPaymentPayload> | null;
    if (!parsed || typeof parsed !== "object" || parsed.x402Version !== 2) return undefined;
    const accepted = parsed.accepted as Partial<X402V2Requirements> | undefined;
    if (!accepted || typeof accepted !== "object" || accepted.scheme !== UPTO_SCHEME) return undefined;
    const p = parsed.payload;
    if (!p || typeof p !== "object") return undefined;
    if ("voucherSignature" in p || "type" in p) return undefined;
    const channel = text(p.channelId);
    const payer = text(p.from);
    const authorizedSigner = text(p.authorizedSigner);
    const maxAmount = text(p.maxAmount);
    const openSlot = typeof p.openSlot === "number" && Number.isSafeInteger(p.openSlot) ? String(p.openSlot) : text(p.openSlot);
    if (!isKey(channel) || !isKey(payer) || !isKey(authorizedSigner)) return undefined;
    if (!maxAmount || !/^[0-9]{1,20}$/.test(maxAmount) || !openSlot || !/^[0-9]{1,20}$/.test(openSlot)) return undefined;
    if (typeof p.expiresAt !== "number" || !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= 0) return undefined;
    if (typeof p.openTransaction !== "string" || p.openTransaction.length === 0) return undefined;
    return { payment: parsed as UptoPaymentPayload, view: { channel, payer, authorizedSigner, expiresAt: p.expiresAt, openSlot, maxAmount } };
  } catch {
    return undefined;
  }
}

/**
 * The reference `upto` facilitator from `@x402/svm`, run in this process with
 * the provider wallet as fee payer, for the open only. It never claims: it is
 * given no voucher key, and the kit never hands it a claim.
 */
export async function referenceUptoDesk(input: { secretKey: Uint8Array; rpcUrl: string; caip2: string; maxChannelLifetimeSeconds: number; pendingRetries?: number; pendingWaitMs?: number }): Promise<UptoDesk> {
  const pendingRetries = input.pendingRetries ?? 6;
  const pendingWaitMs = input.pendingWaitMs ?? 2_500;
  const [{ createKeyPairSignerFromBytes }, { x402Facilitator }, { toFacilitatorSvmSigner }, { UptoSvmScheme }] = await Promise.all([
    import("@solana/kit"),
    import("@x402/core/facilitator"),
    import("@x402/svm"),
    import("@x402/svm/upto/facilitator"),
  ]);
  const signer = await createKeyPairSignerFromBytes(input.secretKey);
  const facilitator = new x402Facilitator();
  type Network = Parameters<typeof facilitator.register>[0];
  facilitator.register(input.caip2 as Network, new UptoSvmScheme(toFacilitatorSvmSigner(signer, { defaultRpcUrl: input.rpcUrl }), { maxChannelLifetimeSecs: input.maxChannelLifetimeSeconds }));
  const kind = facilitator.getSupported().kinds.find((k: { scheme: string; network: string; x402Version: number }) => k.scheme === UPTO_SCHEME && k.network === input.caip2 && k.x402Version === 2);
  const extra = (kind?.extra ?? {}) as { feePayer?: unknown; transactionVersions?: unknown; receiverAuthorizer?: unknown };
  if (typeof extra.feePayer !== "string" || extra.feePayer !== signer.address) throw new Error("the upto facilitator did not name the provider wallet as fee payer");
  if (extra.receiverAuthorizer !== undefined) throw new Error("the upto facilitator must not hold a voucher key");
  const transactionVersions = Array.isArray(extra.transactionVersions) ? extra.transactionVersions.filter((v): v is number => v === 0 || v === 1) : undefined;
  type Payload = Parameters<typeof facilitator.verify>[0];
  type Requirements = Parameters<typeof facilitator.verify>[1];
  return {
    terms: () => ({ feePayer: signer.address, ...(transactionVersions ? { transactionVersions } : {}) }),
    voucherKey(bodyHash, bucket) {
      const key = voucherSigner(input.secretKey, `${bodyHash}|${bucket}`);
      return { address: key.publicKey.toBase58(), sign: (message) => key.sign(message) };
    },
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
    async open(payment, requirements) {
      // The step is the server's to name: the buyer's payment may not carry one.
      const deposit = { ...payment, payload: { ...payment.payload, type: "deposit" } };
      let last: ExactSettled = { ok: false, reason: "settle_failed", landed: "unknown", sent: true };
      for (let attempt = 0; attempt <= pendingRetries; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, pendingWaitMs));
        try {
          const result = await facilitator.settle(deposit as unknown as Payload, requirements as unknown as Requirements);
          if (result.success && typeof result.transaction === "string" && result.transaction.length > 0 && typeof result.payer === "string") return { ok: true, transaction: result.transaction, payer: result.payer };
          const reason = typeof result.errorReason === "string" ? result.errorReason : "settle_failed";
          const transaction = typeof result.transaction === "string" && result.transaction.length > 0 ? result.transaction : undefined;
          const message = (result as { errorMessage?: unknown }).errorMessage;
          if (!transaction) return { ok: false, reason, landed: false, sent: false };
          const pending = reason === EXACT_SETTLEMENT_PENDING || (typeof message === "string" && message.startsWith(EXACT_SETTLEMENT_PENDING));
          if (!pending) return { ok: false, reason, landed: false, sent: true, transaction };
          last = { ok: false, reason: EXACT_SETTLEMENT_PENDING, landed: "unknown", sent: true, transaction };
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message.slice(0, 200) : "settle_failed", landed: "unknown", sent: true };
        }
      }
      return last;
    },
  };
}

/**
 * One channel, as the journal keeps it.
 * `opening`: the open was sent or is about to be. `open`: it landed and the
 * call is running. `claim_signed`: a claim for `charged` was signed and may
 * have been sent. `claimed`: paid out. `returned`: sealed at zero, the whole
 * deposit went back. `reclaimed`: the rent is back too. `void`: the open never
 * landed. `lost`: the channel could not be closed by this provider any more.
 */
export interface UptoChannelRecord {
  channel: string;
  payer: string;
  mint: string;
  deposit: string;
  openSlot: string;
  expiresAt: number;
  bodyHash: string;
  bucket: number;
  openTransaction: string;
  status: "opening" | "open" | "claim_signed" | "claimed" | "returned" | "reclaimed" | "void" | "lost";
  charged?: string;
  fee?: string;
  claimTransaction?: string;
  claimLastValidBlockHeight?: number;
  atMs: number;
}

const CLOSED: ReadonlySet<UptoChannelRecord["status"]> = new Set(["reclaimed", "void", "lost"]);

export interface UptoJournal {
  record(entry: UptoChannelRecord): Promise<void> | void;
  /** The latest record of every channel that still holds money or rent. */
  unfinished(): Promise<UptoChannelRecord[]> | UptoChannelRecord[];
}

function latestByChannel(entries: readonly UptoChannelRecord[]): UptoChannelRecord[] {
  const latest = new Map<string, UptoChannelRecord>();
  for (const entry of entries) latest.set(entry.channel, entry);
  return [...latest.values()].filter((entry) => !CLOSED.has(entry.status));
}

export class MemoryUptoJournal implements UptoJournal {
  private readonly entries: UptoChannelRecord[] = [];
  record(entry: UptoChannelRecord): void {
    this.entries.push(entry);
  }
  unfinished(): UptoChannelRecord[] {
    return latestByChannel(this.entries);
  }
}

/** An append-only file, one JSON line an event. It holds no key and no request text. */
export class FileUptoJournal implements UptoJournal {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    // Fails here, at start, when the file cannot be written.
    appendFileSync(path, "", { mode: 0o600 });
  }
  record(entry: UptoChannelRecord): void {
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }
  unfinished(): UptoChannelRecord[] {
    if (!existsSync(this.path)) return [];
    const entries: UptoChannelRecord[] = [];
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const entry = JSON.parse(line) as UptoChannelRecord;
        if (typeof entry.channel === "string" && typeof entry.payer === "string" && typeof entry.deposit === "string" && typeof entry.bodyHash === "string" && typeof entry.status === "string") entries.push(entry);
      } catch {
        // A torn last line from a crash: the events before it stand.
      }
    }
    return latestByChannel(entries);
  }
}

export type UptoClaimed =
  | { ok: true; transaction: string }
  /** `landed: false`: known not to have moved anything. `"unknown"`: signed and possibly sent; the journal has it. */
  | { ok: false; reason: string; landed: false | "unknown"; transaction?: string };

/**
 * The channels this provider has open or has not yet taken its rent back from,
 * and the transactions that close them. Every close goes through `claim`: for
 * the real cost with the fee beside it, or for zero.
 */
export class UptoBook {
  /** Channels a request is working on now. The sweep leaves them alone. */
  private readonly busy = new Set<string>();
  /** The latest record of each unfinished channel, kept beside the journal so a count needs no file read. */
  private readonly live = new Map<string, UptoChannelRecord>();
  private loaded = false;
  private settled = false;

  constructor(
    private readonly deps: {
      chain: ProviderChain;
      desk: Pick<UptoDesk, "voucherKey">;
      journal: UptoJournal;
      wallet: PublicKey;
      mint: PublicKey;
      tokenProgram: PublicKey;
      decimals: number;
      /** RAP's treasury, which the fee goes to. */
      treasury: PublicKey;
      network: "solana-devnet" | "solana-mainnet-beta";
      now: () => number;
      log: (event: Record<string, unknown>) => void;
    },
  ) {}

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      for (const record of await Promise.resolve(this.deps.journal.unfinished())) if (!this.live.has(record.channel)) this.live.set(record.channel, record);
      this.settled = true;
    } catch {
      this.deps.log({ event: "upto_journal_failed", alert: true });
    }
  }

  /** Writes one event. Never throws: a journal that cannot be written is logged for the operator, and the work goes on. */
  async note(record: UptoChannelRecord): Promise<void> {
    if (CLOSED.has(record.status)) this.live.delete(record.channel);
    else this.live.set(record.channel, record);
    try {
      await this.deps.journal.record(record);
    } catch {
      this.deps.log({ event: "upto_journal_failed", channel: record.channel, status: record.status, alert: true });
    }
  }

  /** Reads the journal once. Until it has, `held` is unknown and the provider offers nothing on this rail. */
  start(): Promise<void> {
    return this.load();
  }

  /** Channels that still hold this wallet's rent: every one not yet reclaimed. Undefined until the journal has been read. */
  held(): number | undefined {
    return this.settled ? this.live.size : undefined;
  }

  /** True when this channel is already known here, whatever its state. One channel pays one request. */
  async knows(channel: string): Promise<boolean> {
    await this.load();
    return this.live.has(channel) || this.busy.has(channel);
  }

  /** Takes a channel for one request. False when another request holds it. */
  take(channel: string): boolean {
    if (this.busy.has(channel)) return false;
    this.busy.add(channel);
    return true;
  }
  leave(channel: string): void {
    this.busy.delete(channel);
  }

  private instructions(record: UptoChannelRecord, charged: bigint, fee: bigint): TransactionInstruction[] {
    const channel = new PublicKey(record.channel);
    const { wallet, mint, tokenProgram } = this.deps;
    const key = this.deps.desk.voucherKey(record.bodyHash, record.bucket);
    const expiresAt = BigInt(record.expiresAt);
    const voucher = charged > 0n ? { signer: new PublicKey(key.address), cumulativeAmount: charged, expiresAt, signature: key.sign(voucherMessage(channel, charged, expiresAt)) } : undefined;
    return [
      ...settleAndSealInstructions({ channel, payee: wallet, ...(voucher ? { voucher } : {}) }),
      distributeInstruction({ channel, payer: new PublicKey(record.payer), payee: wallet, rentPayer: wallet, mint, tokenProgram, treasuryOwner: channelTreasuryOwner(this.deps.network), recipients: [{ recipient: wallet, bps: 10_000 }] }),
      // RAP's fee, out of what the channel just paid this wallet. Left out when it rounds to zero.
      ...(charged > 0n && fee > 0n ? [exactRefundInstruction({ provider: wallet, payer: this.deps.treasury, mint, tokenProgram, decimals: this.deps.decimals, amount: fee })] : []),
    ];
  }

  /**
   * Checks the channel on chain against what this provider recorded for it.
   * `ok` only for an open channel with this wallet in every seat, the recorded
   * payer and deposit, and the voucher key of the request it was offered for.
   */
  async inspect(record: UptoChannelRecord): Promise<{ state: "open" } | { state: "missing" | "closed" | "unreadable" } | { state: "mismatch"; field: string }> {
    let account: Awaited<ReturnType<ProviderChain["readAccount"]>>;
    try {
      account = await this.deps.chain.readAccount(new PublicKey(record.channel));
    } catch {
      return { state: "unreadable" };
    }
    if (!account) return { state: "missing" };
    if (!account.owner.equals(PAYMENT_CHANNELS_PROGRAM)) return { state: "mismatch", field: "owner" };
    const channel = readChannelAccount(account.data);
    if (!channel) return { state: "mismatch", field: "layout" };
    if (channel.status !== CHANNEL_STATUS_OPEN) return { state: "closed" };
    const { wallet, mint } = this.deps;
    if (!channel.payee.equals(wallet)) return { state: "mismatch", field: "payee" };
    if (!channel.rentPayer.equals(wallet)) return { state: "mismatch", field: "rent_payer" };
    if (!channel.mint.equals(mint)) return { state: "mismatch", field: "mint" };
    if (channel.payer.toBase58() !== record.payer) return { state: "mismatch", field: "payer" };
    if (channel.deposit.toString() !== record.deposit) return { state: "mismatch", field: "deposit" };
    if (channel.authorizedSigner.toBase58() !== this.deps.desk.voucherKey(record.bodyHash, record.bucket).address) return { state: "mismatch", field: "authorized_signer" };
    if (channel.openSlot.toString() !== record.openSlot) return { state: "mismatch", field: "open_slot" };
    return { state: "open" };
  }

  /**
   * Closes a channel: pays `charged` to this wallet with `fee` of it on to the
   * treasury, and everything else back to the buyer, in one transaction.
   * `charged` of zero seals it with no voucher and no fee. The signed
   * transaction is written down before it is sent, so one that may have landed
   * is looked up, never guessed at. A sealed channel refuses a second close,
   * so trying again can never pay twice.
   */
  async claim(record: UptoChannelRecord, charged: bigint, fee: bigint): Promise<UptoClaimed> {
    if (charged < 0n || fee < 0n || fee > charged || charged > BigInt(record.deposit)) return { ok: false, reason: "amount_out_of_range", landed: false };
    const seen = await this.inspect(record);
    if (seen.state !== "open") return { ok: false, reason: seen.state === "mismatch" ? `channel_${seen.field}_mismatch` : `channel_${seen.state}`, landed: false };
    let signed: Awaited<ReturnType<ProviderChain["signInstructions"]>>;
    try {
      signed = await this.deps.chain.signInstructions(this.instructions(record, charged, fee));
    } catch {
      return { ok: false, reason: "claim_not_signed", landed: false };
    }
    const pending: UptoChannelRecord = { ...record, status: "claim_signed", charged: charged.toString(), fee: fee.toString(), claimTransaction: signed.signature, claimLastValidBlockHeight: signed.lastValidBlockHeight, atMs: this.deps.now() };
    await this.note(pending);
    try {
      await this.deps.chain.sendSigned(signed);
    } catch {
      const state = await this.deps.chain.signatureState(signed.signature, signed.lastValidBlockHeight).catch(() => "unknown" as const);
      if (state === "failed" || state === "expired") {
        // It moved nothing and never will: the channel is as it was.
        await this.note({ ...record, status: "open", atMs: this.deps.now() });
        return { ok: false, reason: `claim_${state}`, landed: false, transaction: signed.signature };
      }
      if (state !== "landed") return { ok: false, reason: "claim_unconfirmed", landed: "unknown", transaction: signed.signature };
    }
    await this.note({ ...pending, status: charged > 0n ? "claimed" : "returned", atMs: this.deps.now() });
    return { ok: true, transaction: signed.signature };
  }

  /**
   * Looks at every channel no request is working on and moves it on:
   * - an open that was never seen to land is closed at zero if it did, and dropped if it did not;
   * - an open channel whose call never finished (a stop mid-call) is closed at zero, so the buyer has the deposit back;
   * - a claim that was signed is looked up, and sent again for the same amount if it is known dead;
   * - a closed channel past its open slot window has its rent taken back.
   */
  async sweep(): Promise<{ channel: string; status: string }[]> {
    await this.load();
    const done: { channel: string; status: string }[] = [];
    const reclaimable: UptoChannelRecord[] = [];
    let slot: bigint | undefined;
    for (const record of [...this.live.values()]) {
      if (this.busy.has(record.channel)) continue;
      this.busy.add(record.channel);
      try {
        if (record.status === "claimed" || record.status === "returned") {
          slot ??= await this.deps.chain.readSlot().catch((): undefined => undefined);
          if (slot !== undefined && slot > BigInt(record.openSlot) + CHANNEL_OPEN_SLOT_WINDOW) reclaimable.push(record);
          continue;
        }
        if (record.status === "claim_signed" && record.claimTransaction && record.claimLastValidBlockHeight !== undefined) {
          const state = await this.deps.chain.signatureState(record.claimTransaction, record.claimLastValidBlockHeight).catch(() => "unknown" as const);
          if (state === "landed") {
            const status = BigInt(record.charged ?? "0") > 0n ? "claimed" : "returned";
            await this.note({ ...record, status, atMs: this.deps.now() });
            done.push({ channel: record.channel, status });
            continue;
          }
          if (state === "unknown") {
            done.push({ channel: record.channel, status: "pending" });
            continue;
          }
          // Known dead. The same amount is claimed again while the voucher can still be used; after that only a close at zero is left.
          const live = this.deps.now() < (record.expiresAt - 5) * 1000;
          if (!live && BigInt(record.charged ?? "0") > 0n) this.deps.log({ event: "upto_claim_expired", channel: record.channel, charged: record.charged, alert: true });
          const again = await this.claim({ ...record, status: "open" }, live ? BigInt(record.charged ?? "0") : 0n, live ? BigInt(record.fee ?? "0") : 0n);
          done.push({ channel: record.channel, status: again.ok ? (live && BigInt(record.charged ?? "0") > 0n ? "claimed" : "returned") : await this.giveUp(record, again) });
          continue;
        }
        // `opening` or `open`, and no request holds it: its call never finished.
        const seen = await this.inspect(record);
        if (seen.state === "missing") {
          // Not there. An open sent more than a few minutes ago can no longer land.
          if (record.status === "opening" && this.deps.now() - record.atMs < 5 * 60_000) done.push({ channel: record.channel, status: "pending" });
          else {
            await this.note({ ...record, status: "void", atMs: this.deps.now() });
            done.push({ channel: record.channel, status: "void" });
          }
          continue;
        }
        const back = await this.claim({ ...record, status: "open" }, 0n, 0n);
        if (back.ok) this.deps.log({ event: "upto_returned", channel: record.channel, payer: record.payer, deposit: record.deposit, transaction: back.transaction });
        done.push({ channel: record.channel, status: back.ok ? "returned" : await this.giveUp(record, back) });
      } finally {
        this.busy.delete(record.channel);
      }
    }
    for (let at = 0; at < reclaimable.length; at += UPTO_RECLAIMS_PER_TRANSACTION) {
      const batch = reclaimable.slice(at, at + UPTO_RECLAIMS_PER_TRANSACTION);
      // A channel closed after its window is already gone: the close gave the rent back.
      const present: UptoChannelRecord[] = [];
      for (const record of batch) {
        const account = await this.deps.chain.readAccount(new PublicKey(record.channel)).catch(() => undefined);
        if (account === undefined) continue;
        if (account === null) {
          await this.note({ ...record, status: "reclaimed", atMs: this.deps.now() });
          done.push({ channel: record.channel, status: "reclaimed" });
        } else present.push(record);
      }
      if (present.length === 0) continue;
      try {
        const transaction = await this.deps.chain.sendInstructions(present.map((record) => reclaimInstruction(new PublicKey(record.channel), this.deps.wallet)));
        for (const record of present) {
          await this.note({ ...record, status: "reclaimed", atMs: this.deps.now() });
          done.push({ channel: record.channel, status: "reclaimed" });
        }
        this.deps.log({ event: "upto_rent_reclaimed", channels: present.length, transaction });
      } catch {
        // Tried again on the next sweep. Nobody's money waits on it.
        for (const record of present) done.push({ channel: record.channel, status: "reclaim_pending" });
      }
    }
    return done;
  }

  /** A channel this provider can no longer close by itself is written off its list and told to the operator. The buyer can still take the deposit back after the withdraw delay. */
  private async giveUp(record: UptoChannelRecord, failed: Extract<UptoClaimed, { ok: false }>): Promise<string> {
    if (failed.landed === "unknown") return "pending";
    if (failed.reason === "channel_closed") {
      // Sealed by an earlier transaction of this provider that was not seen to land.
      const status = record.status === "claim_signed" && BigInt(record.charged ?? "0") > 0n ? "claimed" : "returned";
      // Which transaction sealed it was not seen here, so the amount on record is this provider's best knowledge, not a reading.
      this.deps.log({ event: "upto_channel_closed_unseen", channel: record.channel, recordedAs: status, alert: status === "claimed" });
      await this.note({ ...record, status, atMs: this.deps.now() });
      return status;
    }
    if (failed.reason === "channel_missing") {
      await this.note({ ...record, status: "void", atMs: this.deps.now() });
      return "void";
    }
    if (failed.reason.endsWith("_mismatch")) {
      await this.note({ ...record, status: "lost", atMs: this.deps.now() });
      this.deps.log({ event: "upto_channel_lost", channel: record.channel, reason: failed.reason, alert: true });
      return "lost";
    }
    return "pending";
  }
}
