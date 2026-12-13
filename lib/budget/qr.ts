/**
 * Server only. Buying an agent's Budget by scanning a Solana Pay QR with a
 * phone wallet (#1375), and claiming its key with that wallet (#1489).
 *
 * A Solana Pay transaction request can ask only for a transaction, so the
 * payer's agreement to the terms rides in the Budget's address: its nonce is
 * `budgetQrCommitmentNonce` of the terms and the QR's ticket id (`./custody`),
 * and only the payer can sign an `open_budget` there. The alert contact and
 * the agent key are not in it: whoever shows the QR must not choose them or
 * hold the key (security review, 13 December 2026).
 *
 * 1. `prepareBudgetQr` (the desktop page): checks the terms and answers a
 *    sealed ticket and the `solana:` link. No key, no email.
 * 2. `buildBudgetQrTransaction` (the wallet's POST): the payer is the wallet
 *    that asks. Claims the ticket for it (one wallet per QR), stores an
 *    unclaimed record and answers the open, which names the ticket's
 *    reference read-only after the program's accounts and carries a
 *    display-only memo.
 * 3. `findBudgetQr` (the desktop page polls): finds the open by its reference
 *    and answers the Budget, so the page can send the payer to the claim.
 * 4. `budgetQrClaimView`, `budgetQrClaimMessage`, `claimBudgetQr` (the claim
 *    page, in the paying wallet's own browser): the payer enters the alert
 *    email, makes a key on its device and signs the ordinary
 *    `relayAuthorizationMessage`; the record becomes a signed one and is
 *    activated (`claimQrSpender`).
 *
 * Devnet only, behind `BUDGET_QR=on`, until a re-review and Nissan's go.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { openBudgetInstruction, p256SpenderAddress } from "@redditech/x402-solana/budget";
import { budgetQrCommitmentNonce, claimQrSpender, createUnclaimedQrSpender, qrClaimAuthorization, QR_CLAIM_SECONDS, recordIdFor, relayAuthorizationMessage, type CustodyDeps, type QrCommitment } from "./custody";
import { emailConfirmRequired, emailProofProblem } from "./email-confirm";
import { budgetMintFor, budgetNetwork, type BudgetNetwork } from "./network";
import { associatedTokenAddress, authorizationOf, BUDGET_DISPUTE_SLOTS, BUDGET_JUDGE_SLOTS, budgetProviders, checkTerms, formatBase, withPriority, type BudgetFailure, type BudgetTokenName, type CheckedTerms } from "./page";
import type { DurableCounter } from "./rate-limit";
import type { SpenderRecord } from "./store";
import { budgetLinkOrigin } from "./watch";

/** How long a QR stays good. Under `AUTHORIZATION_MAX_AGE_SECONDS` (10 min), which the record's `issuedAt` must meet when the wallet asks. */
export const BUDGET_QR_TICKET_SECONDS = 8 * 60;
/** How long after the QR's end the page may still look for its Budget: a wallet can sign just before the end and land a little after. */
export const BUDGET_QR_FIND_GRACE_SECONDS = 30 * 60;
export const BUDGET_QR_PAY_PATH = "/api/budget/v1/qr/pay";
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/**
 * Compute limit for the phone transaction: the open (about 8,000 units) plus
 * the memo program, which spends most of its units checking and logging the
 * text (a devnet simulation on 13 Dec 2026 measured the memo near 60,000 units
 * with a signer account, 68,257 for the whole transaction, so the page's
 * 60,000 limit failed in the wallet). The memo now names no account; this
 * limit keeps room for either.
 */
export const BUDGET_QR_COMPUTE_UNITS = 120_000;
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

type Env = Record<string, string | undefined>;
const fail = (status: number, code: string, message: string): BudgetFailure => ({ ok: false, status, code, message });

/**
 * Whether this server offers the QR path: `BUDGET_QR=on`, on devnet only. A
 * mainnet build refuses it whatever the switch says, until the security
 * review passes and the mainnet gate is added by its own change.
 */
export function budgetQrEnabled(network: BudgetNetwork, env: Env = process.env): boolean {
  return network === "solana-devnet" && env.BUDGET_QR?.trim() === "on";
}

export type BudgetQrTicket = {
  v: 3;
  /** Random, 32 hex characters. Names the one-wallet claim, and the Budget's address commits to it. */
  id: string;
  token: BudgetTokenName;
  total: string;
  providerIds: string[];
  judged: boolean;
  /** How long the Budget stays open, in hours (one of `BUDGET_OPEN_HOUR_CHOICES`). */
  openHours: number;
  issuedAt: number;
  /** Base58 Solana Pay reference key, named read-only by the open so the page can find it. */
  reference: string;
  /** Unix seconds. */
  exp: number;
};

function ticketKey(secret: Buffer): Buffer {
  return createHmac("sha256", secret).update("reddi-budget-qr-ticket-key/1").digest();
}

/** Binds a ticket to one network and program: a server with the same secret elsewhere cannot open it. */
function ticketAad(network: BudgetNetwork, programId: PublicKey): Buffer {
  return Buffer.from(`reddi-budget-qr/3|${network}|${programId.toBase58()}`);
}

/**
 * Seals a ticket with AES-256-GCM. Encrypted, not only signed: the link goes
 * to the wallet's servers and to anyone who sees the screen.
 */
export function sealBudgetQrTicket(ticket: BudgetQrTicket, secret: Buffer, network: BudgetNetwork, programId: PublicKey): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ticketKey(secret), iv);
  cipher.setAAD(ticketAad(network, programId));
  const body = Buffer.concat([cipher.update(JSON.stringify(ticket), "utf8"), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
}

const HEX32 = /^[0-9a-f]{32}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The ticket, when the token is one this server sealed and it has not ended `graceSeconds` ago. */
export function openBudgetQrTicket(
  token: unknown,
  secret: Buffer,
  network: BudgetNetwork,
  programId: PublicKey,
  nowMs: number = Date.now(),
  graceSeconds = 0,
): BudgetQrTicket | undefined {
  if (typeof token !== "string" || token.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(token)) return undefined;
  const raw = Buffer.from(token, "base64url");
  if (raw.length < 12 + 16 + 2) return undefined;
  let t: Partial<BudgetQrTicket>;
  try {
    const decipher = createDecipheriv("aes-256-gcm", ticketKey(secret), raw.subarray(0, 12));
    decipher.setAAD(ticketAad(network, programId));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    t = JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8")) as Partial<BudgetQrTicket>;
  } catch {
    return undefined;
  }
  if (t.v !== 3 || typeof t.id !== "string" || !HEX32.test(t.id) || typeof t.reference !== "string" || !BASE58.test(t.reference)) return undefined;
  if (typeof t.exp !== "number" || !Number.isSafeInteger(t.exp) || (t.exp + graceSeconds) * 1000 <= nowMs) return undefined;
  if (typeof t.issuedAt !== "number" || !Number.isSafeInteger(t.issuedAt) || typeof t.openHours !== "number" || !Number.isSafeInteger(t.openHours)) return undefined;
  return t as BudgetQrTicket;
}

/**
 * The window of the one-wallet claim's counter. The durable counter counts in
 * fixed windows that start at multiples of their length, so a claim whose QR
 * lives across a window's start could be made twice. Of two lengths a second
 * apart, whose starts lie hours apart for the next century and more, one
 * always holds the QR's whole life (issue to end, plus the page's grace).
 */
export function budgetQrClaimWindow(ticket: Pick<BudgetQrTicket, "issuedAt" | "exp">): number {
  const end = ticket.exp + BUDGET_QR_FIND_GRACE_SECONDS;
  for (const w of [86_400, 86_399]) if (Math.floor(ticket.issuedAt / w) === Math.floor(end / w)) return w;
  return 86_398; // Unreachable while the starts of the two above lie further apart than a QR lives.
}

/** Any valid address stands in for the payer while the terms are checked before anyone scans. */
const NO_PAYER_YET = "11111111111111111111111111111111";
/** The terms checks want an alert address; the payer gives the real one at the claim, and this one is never stored or committed to. */
const NO_EMAIL_YET = "claim-with-your-wallet@example.com";

/** Step 1, for the desktop page: the sealed ticket, the agent secret, and the link for the QR. */
export function prepareBudgetQr(
  input: { body: Record<string, unknown>; programId: PublicKey; secret: Buffer; origin: string; nowMs?: number; env?: Env },
): { ok: true; ticket: string; solanaPayUrl: string; reference: string; expiresAt: number } | BudgetFailure {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  // The alert email is given and confirmed at the claim, when the wallet is known.
  const checked = checkTerms({ ...input.body, payer: NO_PAYER_YET, email: NO_EMAIL_YET, nonce: undefined, emailProof: undefined }, input.programId, env, { emailLater: true });
  if ("ok" in checked) return checked;
  const ticket: BudgetQrTicket = {
    v: 3,
    id: randomBytes(16).toString("hex"),
    token: checked.token,
    total: checked.total.toString(),
    providerIds: checked.providers.map((p) => p.id),
    judged: !checked.releaseOnCompletion,
    openHours: Number(checked.openSlots / BigInt(9_000)),
    issuedAt: Math.floor(nowMs / 1000),
    reference: Keypair.generate().publicKey.toBase58(),
    exp: Math.floor(nowMs / 1000) + BUDGET_QR_TICKET_SECONDS,
  };
  const sealed = sealBudgetQrTicket(ticket, input.secret, checked.network, input.programId);
  const payUrl = `${input.origin}${BUDGET_QR_PAY_PATH}?t=${sealed}`;
  return { ok: true, ticket: sealed, solanaPayUrl: `solana:${encodeURIComponent(payUrl)}`, reference: ticket.reference, expiresAt: ticket.exp };
}

/** The terms of a ticket for one payer, with the nonce that commits to them. */
export function budgetQrTermsFor(
  ticket: BudgetQrTicket,
  payer: string,
  programId: PublicKey,
  env: Env,
): { t: CheckedTerms; commitment: QrCommitment } | BudgetFailure {
  const raw = { payer, token: ticket.token, total: ticket.total, providerIds: ticket.providerIds, email: NO_EMAIL_YET, judged: ticket.judged, openHours: ticket.openHours };
  const commitmentOf = (c: CheckedTerms): QrCommitment => {
    // Contact, key and issue time are not committed to (`budgetQrCommitmentMessage`); the payer signs them at the claim.
    const a = authorizationOf(c, 0, programId, env, "-");
    return { network: a.network, payer: a.payer, providers: a.providers, maxReserve: a.maxReserve, terms: a.terms, ticket: ticket.id };
  };
  const first = checkTerms({ ...raw, nonce: undefined }, programId, env, { emailLater: true });
  if ("ok" in first) return first;
  const nonce = budgetQrCommitmentNonce(commitmentOf(first));
  const t = checkTerms({ ...raw, nonce: nonce.toString("hex") }, programId, env, { emailLater: true });
  if ("ok" in t) return t;
  return { t, commitment: commitmentOf(t) };
}

/** What the wallet shows beside the transaction. Display only: nothing relies on it, and it is public on chain, so no email. */
export function budgetQrMemo(t: CheckedTerms, decimals: number, env: Env = process.env): string {
  const hours = Number(t.openSlots / BigInt(9_000));
  return `Reddi Agent Protocol Budget: ${formatBase(t.total, decimals)} ${t.token} for your agent, open ${hours} h, ${t.providers.length} provider${t.providers.length === 1 ? "" : "s"}. Claim its agent key with this wallet at ${new URL(budgetLinkOrigin(env)).host}/budget/claim.`;
}

/**
 * Step 2, the wallet's POST: the open transaction for this wallet. The first
 * wallet to ask claims the QR (a durable counter, so it holds across server
 * instances); the same wallet asking again gets the same Budget, and any
 * other wallet is refused.
 */
export async function buildBudgetQrTransaction(
  input: {
    token: unknown;
    account: unknown;
    programId: PublicKey;
    secret: Buffer;
    blockhash: () => Promise<string>;
    counter: DurableCounter | undefined;
    nowMs?: number;
    env?: Env;
  },
  deps: CustodyDeps,
): Promise<{ ok: true; transaction: string; message: string; budget: string; id: string } | BudgetFailure> {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const ticket = openBudgetQrTicket(input.token, input.secret, budgetNetwork(env), input.programId, nowMs);
  if (!ticket) return fail(410, "qr_expired", "This QR has ended or is not one of ours. Make a fresh one on the page.");
  if (typeof input.account !== "string" || !BASE58.test(input.account)) return fail(400, "invalid_payer", "Send the wallet's account.");
  try {
    new PublicKey(input.account);
  } catch {
    return fail(400, "invalid_payer", "Send the wallet's account.");
  }
  if (!deps.signer) return fail(503, "custody_not_configured", "Budgets are not switched on for this server yet.");
  const terms = budgetQrTermsFor(ticket, input.account, input.programId, env);
  if ("ok" in terms) return terms;
  const { t, commitment } = terms;
  const id = recordIdFor(t.network, t.budget.toBase58());

  const lookUp = async () => {
    try {
      return { ok: true as const, record: await deps.store.byId(id) };
    } catch {
      return { ok: false as const };
    }
  };
  // The same wallet asking again (wallets often fetch twice): the same Budget, while it is still to be opened.
  const sameWallet = (r: NonNullable<Awaited<ReturnType<typeof deps.store.byId>>>) => r.status === "pending" && r.payer === input.account;
  const existing = await lookUp();
  if (!existing.ok) return fail(503, "store_unavailable", "The Budget could not be looked up. Nothing was signed; try again.");
  if (existing.record) {
    if (!sameWallet(existing.record)) return fail(409, "qr_used", "This QR has already opened a Budget. Make a fresh one on the page.");
  } else {
    if (!input.counter) return fail(503, "qr_unavailable", "Phone purchases are paused for a moment. Nothing was signed; try again shortly.");
    const wait = await input.counter(`${t.network}:qr-claim:${ticket.id}`, budgetQrClaimWindow(ticket), 1);
    if (wait === "unavailable") return fail(503, "qr_unavailable", "Phone purchases are paused for a moment. Nothing was signed; try again shortly.");
    if (wait > 0) {
      // Claimed already: by this wallet's other request a moment ago (its record may be stored by now), or by another wallet.
      const again = await lookUp();
      if (!again.ok || !again.record || !sameWallet(again.record)) return fail(409, "qr_used", "This QR has already been used. Make a fresh one on the page.");
    } else {
      const created = await createUnclaimedQrSpender({ ...commitment, budget: t.budget.toBase58(), nonce: t.nonce.toString("hex"), issuedAt: ticket.issuedAt, programId: input.programId }, { ...deps, nowMs });
      if (!created.ok) {
        const status = created.code === "store_unavailable" || created.code === "custody_not_configured" || created.code === "alerts_not_configured" ? 503 : 400;
        // The claim is spent; the page offers a fresh QR.
        return fail(status, created.code, `${created.message} Make a fresh QR on the page.`);
      }
    }
  }

  const mint = budgetMintFor(t.network, t.token) ?? null;
  const open = openBudgetInstruction({
    programId: input.programId,
    payer: t.payer,
    nonce: t.nonce,
    spender: await p256SpenderAddress(deps.signer.publicKey),
    judge: t.judge,
    spenderMayWaive: t.releaseOnCompletion,
    openSlots: t.openSlots,
    disputeSlots: BUDGET_DISPUTE_SLOTS,
    judgeSlots: BUDGET_JUDGE_SLOTS,
    total: t.total,
    perProviderCap: t.cap,
    allowlist: t.providers.map((p) => new PublicKey(p.payee)),
    p256Spender: true,
    ...(mint ? { token: { mint, source: associatedTokenAddress(t.payer, mint), tokenProgram: TOKEN_PROGRAM_ID } } : {}),
  });
  // Solana Pay: the reference, read-only, after every account the program reads (it ignores the rest).
  open.keys.push({ pubkey: new PublicKey(ticket.reference), isSigner: false, isWritable: false });
  const decimals = t.token === "SOL" ? 9 : 6;
  const memo = new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [], data: Buffer.from(budgetQrMemo(t, decimals, env), "utf8") });
  let transaction: string;
  try {
    transaction = withPriority(t.payer, await input.blockhash(), [open, memo], BUDGET_QR_COMPUTE_UNITS);
  } catch {
    return fail(503, "chain_unavailable", "The chain could not be read. Nothing was signed; try again.");
  }
  return { ok: true, transaction, message: `Open a ${formatBase(t.total, decimals)} ${t.token} Budget for your agent. Then claim its key with this wallet at ${new URL(budgetLinkOrigin(env)).host}/budget/claim.`, budget: t.budget.toBase58(), id };
}

export type BudgetQrChain = {
  getSignaturesForAddress(address: PublicKey, options: { limit: number }, commitment: "confirmed"): Promise<readonly { signature: string; err: unknown }[]>;
  /** The fee payer (the first signer) of a landed transaction, or null. */
  feePayerOf(signature: string): Promise<string | null>;
  /** The program that owns an account (base58), or null when there is no account. */
  ownerOf(address: PublicKey): Promise<string | null>;
};

/** How many of the reference's transactions the page's lookup lists (the RPC's most for one request). */
export const BUDGET_QR_FIND_SIGNATURES = 1_000;
/** How many different fee payers the lookup tries, oldest transaction first. */
export const BUDGET_QR_FIND_PAYERS = 20;

/**
 * Step 3, for the desktop page: the record of the Budget this QR opened, once
 * a transaction naming its reference has landed. Anyone can land a
 * transaction that names the reference, so each candidate's fee payer is only
 * a guess: the address rebuilt from it and the ticket's terms must hold a
 * Budget under RAP's program, which only that payer could have opened there.
 *
 * Oldest first: the reference is secret until the payer's own transaction
 * lands, so that one is the first to name it and strangers can only add
 * newer ones. Reading the newest few instead would let a handful of cheap
 * transactions push the payer's open out of sight for good.
 */
export async function findBudgetQr(
  input: { token: unknown; programId: PublicKey; secret: Buffer; chain: BudgetQrChain; nowMs?: number; env?: Env },
): Promise<{ ok: true; state: "waiting" } | { ok: true; state: "found"; id: string; budget: string; payer: string } | BudgetFailure> {
  const env = input.env ?? process.env;
  const ticket = openBudgetQrTicket(input.token, input.secret, budgetNetwork(env), input.programId, input.nowMs ?? Date.now(), BUDGET_QR_FIND_GRACE_SECONDS);
  if (!ticket) return fail(410, "qr_expired", "This QR has ended. Make a fresh one.");
  const signatures = await input.chain.getSignaturesForAddress(new PublicKey(ticket.reference), { limit: BUDGET_QR_FIND_SIGNATURES }, "confirmed");
  const tried = new Set<string>();
  // The RPC lists newest first.
  for (const s of [...signatures].reverse()) {
    if (s.err) continue;
    if (tried.size >= BUDGET_QR_FIND_PAYERS) break;
    const payer = await input.chain.feePayerOf(s.signature);
    if (!payer || tried.has(payer)) continue;
    tried.add(payer);
    const terms = budgetQrTermsFor(ticket, payer, input.programId, env);
    if ("ok" in terms) continue;
    if ((await input.chain.ownerOf(terms.t.budget)) !== input.programId.toBase58()) continue;
    const budget = terms.t.budget.toBase58();
    return { ok: true, state: "found", id: recordIdFor(terms.t.network, budget), budget, payer };
  }
  return { ok: true, state: "waiting" };
}

/** The path of the claim page, for a Budget's address. */
export function budgetQrClaimPath(budget: string): string {
  return `/budget/claim?b=${encodeURIComponent(budget)}`;
}

export type BudgetQrClaimView = {
  budget: string;
  payer: string;
  token: string;
  /** Base units and the token's decimals. */
  total: string;
  decimals: number;
  providers: { name: string; payee: string }[];
  judged: boolean;
  openHours: number;
  /** Unix seconds: the claim must be made before this. */
  claimBy: number;
  state: "unclaimed" | "claimed" | "expired";
  /** Whether the alert email must be confirmed for this wallet before the claim. */
  emailConfirm: boolean;
};

/** What the claim page shows of a QR Budget. All of it is public on chain already, but for the provider names. */
export function budgetQrClaimView(record: SpenderRecord | undefined, nowMs: number = Date.now(), env: Env = process.env): BudgetQrClaimView | BudgetFailure {
  if (!record || !record.budget || !record.terms || !record.qrTicket || !record.authorization) return fail(404, "unknown_budget", "No Budget bought by QR has that address.");
  const t = record.terms;
  const named = new Map(budgetProviders(env).map((p) => [p.payee, p.name]));
  const claimBy = record.authorization.kind === "qr-unclaimed" ? record.authorization.issuedAt + QR_CLAIM_SECONDS : 0;
  const state = record.authorization.kind !== "qr-unclaimed" ? "claimed" : Math.floor(nowMs / 1000) > claimBy || record.status !== "pending" ? "expired" : "unclaimed";
  return {
    budget: record.budget,
    payer: record.payer,
    token: t.tokenName,
    total: t.total,
    decimals: t.tokenName === "SOL" ? 9 : 6,
    providers: record.expectedPayees.map((payee) => ({ name: named.get(payee) ?? "Provider", payee })),
    judged: t.judge !== null,
    openHours: Number(BigInt(t.openSlots) / BigInt(9_000)),
    claimBy,
    state,
    emailConfirm: emailConfirmRequired(record.network, env),
  };
}

/** The text the paying wallet signs to claim the key (`relayAuthorizationMessage` with the payer's contact and key hash). */
export function budgetQrClaimMessage(
  record: SpenderRecord | undefined,
  claim: { email: unknown; agentKeySha256: unknown },
  nowMs: number = Date.now(),
): { ok: true; message: string; issuedAt: number } | BudgetFailure {
  if (typeof claim.email !== "string" || claim.email.length > 254) return fail(400, "contact_required", "Give the email for this Budget's alerts.");
  if (typeof claim.agentKeySha256 !== "string" || !/^[0-9a-f]{64}$/.test(claim.agentKeySha256)) return fail(400, "invalid_agent_key", "The agent key's hash is not valid.");
  if (!record) return fail(404, "unknown_budget", "No Budget bought by QR has that address.");
  const issuedAt = Math.floor(nowMs / 1000);
  const a = qrClaimAuthorization(record, { email: claim.email.trim(), agentKeySha256: claim.agentKeySha256, issuedAt });
  if (!a) return fail(409, "already_claimed", "This Budget's key has already been claimed, or it was not bought by QR.");
  return { ok: true, message: Buffer.from(relayAuthorizationMessage(a)).toString("base64"), issuedAt };
}

/** The claim itself: the alert email's confirmation where it is required, then `claimQrSpender`. */
export async function claimBudgetQr(
  input: { id: string; body: Record<string, unknown>; programId: PublicKey; nowMs?: number; env?: Env },
  deps: CustodyDeps,
): Promise<{ ok: true; id: string; budget: string } | BudgetFailure> {
  const env = input.env ?? process.env;
  const b = input.body;
  if (typeof b.email !== "string" || typeof b.agentKeySha256 !== "string" || typeof b.signature !== "string" || b.signature.length > 200 || typeof b.issuedAt !== "number") {
    return fail(400, "invalid_request", "Send the email, the key's hash, the issue time and the wallet's signature.");
  }
  let record;
  try {
    record = await deps.store.byId(input.id);
  } catch {
    return fail(503, "store_unavailable", "The Budget could not be looked up; try again.");
  }
  if (!record) return fail(404, "unknown_budget", "No Budget bought by QR has that address.");
  const unproved = emailProofProblem({ network: record.network, payer: record.payer, email: b.email.trim(), proof: b.emailProof, nowMs: input.nowMs, env });
  if (unproved === "not_configured") return fail(503, "email_confirm_not_configured", "Claims are paused while alert confirmation is set up. Try again later.");
  if (unproved) return fail(409, "email_unconfirmed", "Confirm your alert email first: we send a link to it, and you can claim the key once you have opened it.");
  const claimed = await claimQrSpender(
    { id: input.id, email: b.email, agentKeySha256: b.agentKeySha256, issuedAt: b.issuedAt, signature: b.signature, programId: input.programId },
    { ...deps, ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}), env },
  );
  if (!claimed.ok) {
    const status = { not_the_payer: 403, unknown_budget_key: 404, already_claimed: 409, claim_expired: 410, budget_not_found: 409, store_unavailable: 503, chain_unavailable: 503, alerts_not_configured: 503, wrong_cluster: 503 }[claimed.code] ?? 400;
    return fail(status, claimed.code, claimed.message);
  }
  return { ok: true, id: claimed.record.id, budget: claimed.record.budget! };
}
