/**
 * @jest-environment node
 *
 * Buying a Budget by scanning a Solana Pay QR (#1375): the Budget's address
 * commits to the record's terms, one wallet per QR, and the signer refuses a
 * record whose terms were changed.
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign as nodeSign } from "crypto";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { BUDGET_DISCRIMINATORS, BUDGET_FLAG_P256_SPENDER, budgetAddress, compressP256PublicKey, p256SpenderAddress } from "@redditech/x402-solana/budget";
import { activateSpender, budgetQrCommitmentMessage, budgetQrCommitmentNonce, QR_CLAIM_SECONDS, recordAuthorizationProblem } from "@/lib/budget/custody";
import type { SpenderSigner } from "@/lib/budget/kms";
import { openBudgetLimits, openBudgetRoom } from "@/lib/budget/open-limits";
import { BUDGET_DISPUTE_SLOTS, BUDGET_OPEN_SLOTS, budgetProviders } from "@/lib/budget/page";
import {
  BUDGET_QR_COMPUTE_UNITS,
  BUDGET_QR_FIND_GRACE_SECONDS,
  BUDGET_QR_TICKET_SECONDS,
  budgetQrClaimMessage,
  budgetQrClaimView,
  budgetQrClaimWindow,
  claimBudgetQr,
  budgetQrEnabled,
  buildBudgetQrTransaction,
  findBudgetQr,
  BUDGET_QR_FIND_PAYERS,
  BUDGET_QR_FIND_SIGNATURES,
  MEMO_PROGRAM_ID,
  openBudgetQrTicket,
  prepareBudgetQr,
  type BudgetQrChain,
} from "@/lib/budget/qr";
import type { DurableCounter } from "@/lib/budget/rate-limit";
import { budgetProgramIdFor } from "@/lib/budget/network";
import { GENESIS_HASH, MemoryBudgetCustodyStore, type SpenderRecord } from "@/lib/budget/store";

const PROGRAM = budgetProgramIdFor("solana-devnet");
const NOW_MS = Date.UTC(2026, 11, 11, 0, 0, 0);
const CREATED = BigInt(9_000_000);
const BLOCKHASH = Keypair.generate().publicKey.toBase58();
const SECRET = Buffer.from("a-test-secret-that-is-long-enough-for-the-qr-path", "utf8");
const ENV = { BUDGET_OPS_EMAIL: "ops@example.com", RESEND_API_KEY: "re_test", BUDGET_ALERT_FROM: "alerts@example.com" };
const ORIGIN = "https://devnet.example.test";

const providers = budgetProviders();
const [A, B] = providers;
const body = { token: "SOL", total: "30000000", providerIds: [A.id, B.id], email: "me@example.com" };

function kms(): SpenderSigner {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { publicKey: compressP256PublicKey(publicKey.export({ format: "der", type: "spki" }).subarray(-65)), sign: async (m) => Uint8Array.from(nodeSign("sha256", m, privateKey)) };
}

function deps() {
  return { store: new MemoryBudgetCustodyStore(), signer: kms(), sender: { email: async () => "sent" as const, webhook: async () => "sent" as const }, env: ENV, nowMs: NOW_MS };
}

/** A durable counter in memory: the database's `budget_rate_hit`. */
function counter(): DurableCounter {
  const hits = new Map<string, number>();
  return async (bucket, _window, limit) => {
    const n = (hits.get(bucket) ?? 0) + 1;
    hits.set(bucket, n);
    return n > limit ? 60 : 0;
  };
}

function u64(v: bigint) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

function budgetBytes(o: { payer: PublicKey; spender: PublicKey; total: bigint; allowlist: PublicKey[] }): Uint8Array {
  const data = Buffer.alloc(349);
  Buffer.from(BUDGET_DISCRIMINATORS["account:Budget"]).copy(data, 0);
  o.payer.toBuffer().copy(data, 8);
  o.spender.toBuffer().copy(data, 40);
  u64(CREATED).copy(data, 152);
  u64(BUDGET_OPEN_SLOTS).copy(data, 160);
  u64(BUDGET_DISPUTE_SLOTS).copy(data, 168);
  u64(BUDGET_OPEN_SLOTS).copy(data, 176);
  u64(o.total).copy(data, 184);
  u64(o.total).copy(data, 192);
  u64(o.total / BigInt(2)).copy(data, 200);
  o.allowlist.forEach((k, i) => k.toBuffer().copy(data, 208 + 32 * i));
  data[346] = BUDGET_FLAG_P256_SPENDER;
  return data;
}

function prepare(nowMs = NOW_MS) {
  const prepared = prepareBudgetQr({ body, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs, env: ENV });
  if (!prepared.ok) throw new Error(prepared.message);
  return prepared;
}

async function scan(ticket: string, wallet: PublicKey, d = deps(), c: DurableCounter | "none" = counter(), nowMs = NOW_MS) {
  return buildBudgetQrTransaction({ token: ticket, account: wallet.toBase58(), programId: PROGRAM, secret: SECRET, blockhash: async () => BLOCKHASH, counter: c === "none" ? undefined : c, nowMs, env: ENV }, d);
}

describe("Budget QR: switch", () => {
  it("is on only with BUDGET_QR=on, and never on mainnet", () => {
    expect(budgetQrEnabled("solana-devnet", {})).toBe(false);
    expect(budgetQrEnabled("solana-devnet", { BUDGET_QR: "on" })).toBe(true);
    expect(budgetQrEnabled("solana-mainnet-beta", { BUDGET_QR: "on" })).toBe(false);
  });
});

describe("Budget QR: prepare", () => {
  it("answers a solana: link to this app and no key: the page that shows the QR never holds one (#1489)", () => {
    const prepared = prepare();
    expect(prepared).not.toHaveProperty("agentSecret");
    const url = decodeURIComponent(prepared.solanaPayUrl.replace(/^solana:/, ""));
    expect(url.startsWith(`${ORIGIN}/api/budget/v1/qr/pay?t=`)).toBe(true);
    expect(prepared.expiresAt).toBe(Math.floor(NOW_MS / 1000) + BUDGET_QR_TICKET_SECONDS);
    const ticket = openBudgetQrTicket(prepared.ticket, SECRET, "solana-devnet", PROGRAM, NOW_MS)!;
    expect(JSON.stringify(ticket)).not.toContain("me@example.com");
    expect(ticket).not.toHaveProperty("email");
    expect(ticket).not.toHaveProperty("agentKeySha256");
  });

  it("opens a ticket only for the network and program it was sealed for (security review A-06)", () => {
    const { ticket } = prepare();
    expect(openBudgetQrTicket(ticket, SECRET, "solana-mainnet-beta", PROGRAM, NOW_MS)).toBeUndefined();
    expect(openBudgetQrTicket(ticket, SECRET, "solana-devnet", Keypair.generate().publicKey, NOW_MS)).toBeUndefined();
  });

  it("refuses bad terms before any QR is made", () => {
    expect(prepareBudgetQr({ body: { ...body, providerIds: [] }, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: ENV })).toMatchObject({ ok: false, code: "providers_required" });
  });

  it("makes a QR where the alert email must be confirmed: that is asked for at the claim, when the wallet is known (#1489 C7)", () => {
    expect(prepareBudgetQr({ body, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: { ...ENV, BUDGET_REQUIRE_CONFIRMED_EMAIL: "true" } }).ok).toBe(true);
  });

  it("opens only tickets it sealed, and not after they end", () => {
    const { ticket } = prepare();
    expect(openBudgetQrTicket(ticket, SECRET, "solana-devnet", PROGRAM, NOW_MS)).toBeDefined();
    expect(openBudgetQrTicket(ticket, Buffer.from("another-secret-another-secret-another"), "solana-devnet", PROGRAM, NOW_MS)).toBeUndefined();
    const raw = Buffer.from(ticket, "base64url");
    raw[20] ^= 1;
    expect(openBudgetQrTicket(raw.toString("base64url"), SECRET, "solana-devnet", PROGRAM, NOW_MS)).toBeUndefined();
    expect(openBudgetQrTicket(ticket, SECRET, "solana-devnet", PROGRAM, NOW_MS + BUDGET_QR_TICKET_SECONDS * 1000)).toBeUndefined();
  });
});

describe("Budget QR: the wallet's transaction (RAP-TUT-PAY-S1)", () => {
  it("builds the open at the address that commits to the terms, with the reference and a memo, and stores an unclaimed record", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const built = await scan(prepared.ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    const tx = Transaction.from(Buffer.from(built.transaction, "base64"));
    expect(tx.feePayer?.equals(wallet)).toBe(true);
    const open = tx.instructions.find((ix) => ix.programId.equals(PROGRAM))!;
    expect(open.keys[0].pubkey.toBase58()).toBe(built.budget);
    const ticket = openBudgetQrTicket(prepared.ticket, SECRET, "solana-devnet", PROGRAM, NOW_MS)!;
    const last = open.keys[open.keys.length - 1];
    expect(last).toMatchObject({ isSigner: false, isWritable: false });
    expect(last.pubkey.toBase58()).toBe(ticket.reference);
    const memo = tx.instructions.find((ix) => ix.programId.equals(MEMO_PROGRAM_ID))!;
    expect(memo.keys).toHaveLength(0);
    // The memo program's units sank the first devnet run (68,257 measured against a 60,000 limit).
    const limit = tx.instructions.find((ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2)!;
    expect(limit.data.readUInt32LE(1)).toBe(BUDGET_QR_COMPUTE_UNITS);
    expect(BUDGET_QR_COMPUTE_UNITS).toBeGreaterThanOrEqual(100_000);
    expect(memo.data.toString("utf8")).toContain("/budget/claim");
    expect(built.message).toContain("claim its key with this wallet");

    const record = (await d.store.byId(built.id))!;
    expect(record).toMatchObject({ status: "pending", payer: wallet.toBase58(), budget: built.budget, authorization: { kind: "qr-unclaimed" }, contact: {}, qrTicket: ticket.id });
    expect(record.authorization?.signature).toBeUndefined();
    expect(record.agentSecretSha256).toBeUndefined();
    // Nothing is approved for it until the payer claims it (#1489 C2).
    expect(recordAuthorizationProblem(record)).toMatch(/not claimed/);
  });


  it("keeps the open period the page picked (7 days) through the QR, in the record and the transaction", async () => {
    const prepared = prepareBudgetQr({ body: { ...body, openHours: 168 }, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: ENV });
    if (!prepared.ok) throw new Error(prepared.message);
    const d = deps();
    const built = await scan(prepared.ticket, Keypair.generate().publicKey, d);
    if (!built.ok) throw new Error(built.message);
    const record = (await d.store.byId(built.id))!;
    expect(record.terms?.openSlots).toBe((BigInt(168) * BigInt(9_000)).toString());
    const memo = Transaction.from(Buffer.from(built.transaction, "base64")).instructions.find((ix) => ix.programId.equals(MEMO_PROGRAM_ID))!;
    expect(memo.data.toString("utf8")).toContain("open 168 h");
    expect(prepareBudgetQr({ body: { ...body, openHours: 5 }, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: ENV })).toMatchObject({ ok: false, code: "invalid_open_period" });
  });

  it("gives the same wallet the same Budget when it asks again, and refuses a second wallet (RAP-TUT-PAY-S5)", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const c = counter();
    const first = await scan(prepared.ticket, wallet, d, c);
    const again = await scan(prepared.ticket, wallet, d, c);
    if (!first.ok || !again.ok) throw new Error("expected both to build");
    expect(again.budget).toBe(first.budget);
    const other = await scan(prepared.ticket, Keypair.generate().publicKey, d, c);
    expect(other).toMatchObject({ ok: false, code: "qr_used" });
  });

  it("claims a QR in one counter window for its whole life, whatever time it is made (security review A-02, B-03)", () => {
    const life = BUDGET_QR_TICKET_SECONDS + BUDGET_QR_FIND_GRACE_SECONDS;
    const start = Date.UTC(2026, 11, 13) / 1000 - 2 * life;
    for (let issuedAt = start; issuedAt < start + 4 * life; issuedAt += 7) {
      const w = budgetQrClaimWindow({ issuedAt, exp: issuedAt + BUDGET_QR_TICKET_SECONDS });
      expect(w === 86_400 || w === 86_399).toBe(true);
      expect(Math.floor(issuedAt / w)).toBe(Math.floor((issuedAt + life) / w));
    }
  });

  it("refuses a second wallet even when the counter's windows would have turned over", async () => {
    // A counter keyed by window start, as budget_rate_hit is: a claim must not reset inside the QR's life.
    const hits = new Map<string, number>();
    let clockS = 0;
    const windowed: DurableCounter = async (bucket, windowSeconds, limit) => {
      const key = `${bucket}|${Math.floor(clockS / windowSeconds)}`;
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      return n > limit ? 60 : 0;
    };
    // Made 2 minutes before midnight UTC, scanned by a second wallet 5 minutes later.
    const madeMs = Date.UTC(2026, 11, 14) - 2 * 60_000;
    const prepared = prepare(madeMs);
    const d = { ...deps(), nowMs: madeMs };
    clockS = madeMs / 1000;
    expect((await scan(prepared.ticket, Keypair.generate().publicKey, d, windowed, madeMs)).ok).toBe(true);
    clockS = madeMs / 1000 + 5 * 60;
    expect(await scan(prepared.ticket, Keypair.generate().publicKey, { ...d, nowMs: madeMs + 5 * 60_000 }, windowed, madeMs + 5 * 60_000)).toMatchObject({ ok: false, code: "qr_used" });
  });

  it("lets the same wallet's second request through when the first one's claim is already counted", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const first = await scan(prepared.ticket, wallet, d, counter());
    if (!first.ok) throw new Error(first.message);
    // A fresh counter that says "claimed": the record from the first request is in the store.
    const claimed: DurableCounter = async () => 60;
    const again = await scan(prepared.ticket, wallet, d, claimed);
    expect(again.ok && again.budget).toBe(first.budget);
    expect(await scan(prepared.ticket, Keypair.generate().publicKey, d, claimed)).toMatchObject({ ok: false, code: "qr_used" });
  });

  it("refuses once the Budget is open, even to the same wallet", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const c = counter();
    const first = await scan(prepared.ticket, wallet, d, c);
    if (!first.ok) throw new Error(first.message);
    const record = (await d.store.byId(first.id))!;
    await d.store.update({ ...record, status: "open", version: record.version + 1 });
    expect(await scan(prepared.ticket, wallet, d, c)).toMatchObject({ ok: false, code: "qr_used" });
  });

  it("makes nothing from an ended QR (RAP-TUT-PAY-S4)", async () => {
    const prepared = prepare();
    const d = deps();
    const late = await scan(prepared.ticket, Keypair.generate().publicKey, d, counter(), NOW_MS + BUDGET_QR_TICKET_SECONDS * 1000 + 1);
    expect(late).toMatchObject({ ok: false, code: "qr_expired" });
    expect(await d.store.withStatus(["pending", "open"])).toHaveLength(0);
  });

  it("fails closed when the one-wallet claim cannot be counted", async () => {
    const prepared = prepare();
    const d = deps();
    expect(await scan(prepared.ticket, Keypair.generate().publicKey, d, "none")).toMatchObject({ ok: false, code: "qr_unavailable" });
    expect(await scan(prepared.ticket, Keypair.generate().publicKey, d, async () => "unavailable")).toMatchObject({ ok: false, code: "qr_unavailable" });
    expect(await d.store.withStatus(["pending", "open"])).toHaveLength(0);
  });

  it("is not activated before its payer claims it (#1489 C2)", async () => {
    const wallet = Keypair.generate();
    const d = deps();
    const built = await scan(prepare().ticket, wallet.publicKey, d);
    if (!built.ok) throw new Error(built.message);
    const activated = await activateSpender({ id: built.id, programId: PROGRAM }, { ...d, chain: await openChain(d, wallet.publicKey, [built.budget]) } as Parameters<typeof activateSpender>[1]);
    expect(activated).toMatchObject({ ok: false, code: "not_claimed" });
  });
});

/** A wallet's Ed25519 signature, as `signMessage` makes it. */
function walletSign(wallet: Keypair, message: Uint8Array): string {
  const key = createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", d: Buffer.from(wallet.secretKey.subarray(0, 32)).toString("base64url"), x: wallet.publicKey.toBuffer().toString("base64url") },
    format: "jwk",
  });
  return nodeSign(null, message, key).toString("base64");
}

/** The chain with these Budgets open under RAP's program, for this payer and the relay's spender. */
async function openChain(d: ReturnType<typeof deps>, payer: PublicKey, budgets: string[]) {
  const spender = await p256SpenderAddress(d.signer.publicKey);
  const accounts = new Map(budgets.map((b) => [b, budgetBytes({ payer, spender, total: BigInt(30_000_000), allowlist: [new PublicKey(A.payee), new PublicKey(B.payee)] })]));
  return {
    async readAccount(address: PublicKey) {
      const data = accounts.get(address.toBase58());
      return data ? { owner: PROGRAM, data } : null;
    },
    async reservations() {
      return [];
    },
    async slot() {
      return CREATED + BigInt(10);
    },
    async genesisHash() {
      return GENESIS_HASH["solana-devnet"];
    },
  };
}

const KEY_HASH = createHash("sha256").update("rap_budget_" + "k".repeat(43)).digest("hex");

/** Scans a fresh QR with `wallet` and opens its Budget on chain; answers the deps (with that chain) and the build. */
async function boughtByQr(wallet = Keypair.generate()) {
  const base = deps();
  const built = await scan(prepare().ticket, wallet.publicKey, base);
  if (!built.ok) throw new Error(built.message);
  const d = { ...base, chain: await openChain(base, wallet.publicKey, [built.budget]) };
  return { d, built, wallet };
}

async function claimWith(d: Awaited<ReturnType<typeof boughtByQr>>["d"], id: string, signer: Keypair, over: Partial<{ email: string; agentKeySha256: string; nowMs: number; env: Record<string, string> }> = {}) {
  const record = await d.store.byId(id);
  const email = over.email ?? "payer@example.com";
  const agentKeySha256 = over.agentKeySha256 ?? KEY_HASH;
  const nowMs = over.nowMs ?? NOW_MS + 60_000;
  const message = budgetQrClaimMessage(record, { email, agentKeySha256 }, nowMs);
  if (!message.ok) return message;
  const signature = walletSign(signer, Buffer.from(message.message, "base64"));
  return claimBudgetQr({ id, body: { email, agentKeySha256, issuedAt: message.issuedAt, signature }, programId: PROGRAM, nowMs, env: over.env ?? ENV }, d as Parameters<typeof claimBudgetQr>[1]);
}

describe("Budget QR: the paying wallet claims the key (#1489)", () => {
  it("C1: the payer's signature over its email and key hash makes the record an ordinary signed one, which then activates", async () => {
    const { d, built, wallet } = await boughtByQr();
    const view = budgetQrClaimView(await d.store.byId(built.id), NOW_MS + 60_000, ENV);
    expect(view).toMatchObject({ budget: built.budget, payer: wallet.publicKey.toBase58(), state: "unclaimed", openHours: 72 });
    const claimed = await claimWith(d, built.id, wallet);
    expect(claimed).toEqual({ ok: true, id: built.id, budget: built.budget });
    const record = (await d.store.byId(built.id))!;
    expect(record).toMatchObject({ contact: { email: "payer@example.com" }, agentSecretSha256: KEY_HASH });
    expect(record.authorization?.kind).toBeUndefined();
    expect(record.authorization?.signature).toBeDefined();
    expect(recordAuthorizationProblem(record)).toBeUndefined();
    const activated = await activateSpender({ id: built.id, programId: PROGRAM }, { ...d, nowMs: NOW_MS + 60_000 } as Parameters<typeof activateSpender>[1]);
    expect(activated.ok ? "ok" : activated.code).toBe("ok");
    expect(budgetQrClaimView(await d.store.byId(built.id), NOW_MS + 60_000, ENV)).toMatchObject({ state: "claimed" });
  });

  it("C3: another wallet's signature is refused, and the record stays unclaimed", async () => {
    const { d, built } = await boughtByQr();
    expect(await claimWith(d, built.id, Keypair.generate())).toMatchObject({ ok: false, code: "not_the_payer" });
    expect((await d.store.byId(built.id))!.authorization?.kind).toBe("qr-unclaimed");
  });

  it("C4: a record rewritten before the claim (providers, total, judge, ticket) is refused: the address commits to the terms", async () => {
    for (const rewrite of [
      (r: SpenderRecord) => ({ ...r, expectedPayees: [Keypair.generate().publicKey.toBase58(), ...r.expectedPayees.slice(1)] }),
      (r: SpenderRecord) => ({ ...r, terms: { ...r.terms!, total: "60000000" } }),
      (r: SpenderRecord) => ({ ...r, terms: { ...r.terms!, judge: Keypair.generate().publicKey.toBase58() } }),
      (r: SpenderRecord) => ({ ...r, qrTicket: "0".repeat(32) }),
    ]) {
      const { d, built, wallet } = await boughtByQr();
      const r = (await d.store.byId(built.id))!;
      await d.store.update({ ...rewrite(r), version: r.version + 1 });
      expect(await claimWith(d, built.id, wallet)).toMatchObject({ ok: false, code: "record_untrusted" });
    }
  });

  it("C5: a claim before the Budget is open on chain is refused", async () => {
    const wallet = Keypair.generate();
    const base = deps();
    const built = await scan(prepare().ticket, wallet.publicKey, base);
    if (!built.ok) throw new Error(built.message);
    const d = { ...base, chain: await openChain(base, wallet.publicKey, []) };
    expect(await claimWith(d, built.id, wallet)).toMatchObject({ ok: false, code: "budget_not_found" });
    expect((await d.store.byId(built.id))!.authorization?.kind).toBe("qr-unclaimed");
  });

  it("C6: a late claim and a second claim are refused", async () => {
    const { d, built, wallet } = await boughtByQr();
    const late = NOW_MS + (QR_CLAIM_SECONDS + 1) * 1000;
    expect(await claimWith(d, built.id, wallet, { nowMs: late })).toMatchObject({ ok: false, code: "claim_expired" });
    expect(budgetQrClaimView(await d.store.byId(built.id), late, ENV)).toMatchObject({ state: "expired" });
    expect((await claimWith(d, built.id, wallet)).ok).toBe(true);
    expect(await claimWith(d, built.id, wallet, { agentKeySha256: "f".repeat(64) })).toMatchObject({ ok: false, code: "already_claimed" });
  });

  it("C7: where the alert email must be confirmed, the claim needs the wallet's proof", async () => {
    const { d, built, wallet } = await boughtByQr();
    const env = { ...ENV, BUDGET_REQUIRE_CONFIRMED_EMAIL: "true", BUDGET_EMAIL_CONFIRM_SECRET: "x".repeat(48) };
    expect(await claimWith(d, built.id, wallet, { env })).toMatchObject({ ok: false, code: "email_unconfirmed" });
  });
});

describe("Budget QR: the signer holds the record to the address (RAP-TUT-PAY-S3, S6)", () => {
  async function record(): Promise<SpenderRecord> {
    const { d, built, wallet } = await boughtByQr();
    const claimed = await claimWith(d, built.id, wallet);
    if (!claimed.ok) throw new Error(claimed.message);
    return (await d.store.byId(built.id))!;
  }

  const other = () => Keypair.generate().publicKey.toBase58();
  const cases: [string, (r: SpenderRecord) => SpenderRecord][] = [
    ["agent key hash", (r) => ({ ...r, agentSecretSha256: "0".repeat(64) })],
    ["alert email", (r) => ({ ...r, contact: { email: "attacker@example.com" } })],
    ["max reserve", (r) => ({ ...r, maxReserve: (BigInt(r.maxReserve!) * BigInt(2)).toString() })],
    ["providers", (r) => ({ ...r, expectedPayees: [other(), ...r.expectedPayees.slice(1)] })],
    ["total", (r) => ({ ...r, terms: { ...r.terms!, total: "60000000" } })],
    ["judge", (r) => ({ ...r, terms: { ...r.terms!, judge: other() } })],
    ["waive flag", (r) => ({ ...r, terms: { ...r.terms!, spenderMayWaive: true } })],
    ["issued at", (r) => ({ ...r, authorization: { ...r.authorization!, issuedAt: r.authorization!.issuedAt + 1 } })],
    ["payer", (r) => ({ ...r, payer: other() })],
    ["budget", (r) => ({ ...r, budget: other() })],
    ["program", (r) => ({ ...r, terms: { ...r.terms!, programId: other() } })],
    ["QR ticket", (r) => ({ ...r, qrTicket: "0".repeat(32) })],
  ];
  it.each(cases)("refuses a record whose %s was rewritten", async (_name, rewrite) => {
    const r = await record();
    expect(recordAuthorizationProblem(r)).toBeUndefined();
    expect(recordAuthorizationProblem(rewrite(r))).toBeDefined();
  });

  it("C8: a claimed record is held to the payer's signature and to its address alike", async () => {
    const r = await record();
    // Unclaimed again by a rewrite: nothing is approved.
    expect(recordAuthorizationProblem({ ...r, authorization: { issuedAt: r.authorization!.issuedAt, kind: "qr-unclaimed" } })).toBeDefined();
    // Its signature moved onto a random-nonce address (the connect-wallet path's) is not the payer's.
    const random = budgetAddress(new PublicKey(r.payer), Buffer.alloc(16, 9), PROGRAM).toBase58();
    expect(recordAuthorizationProblem({ ...r, budget: random })).toBeDefined();
  });

  it("commits to the Budget's terms and the QR's ticket, but not the contact, the key or the issue time", () => {
    const c = {
      network: "solana-devnet" as const,
      payer: other(),
      providers: [A.payee],
      maxReserve: BigInt(5),
      ticket: "a".repeat(32),
      terms: { site: "x", programId: PROGRAM.toBase58(), mint: null, tokenName: "SOL", total: BigInt(10), judge: null, openSlots: BigInt(1), disputeSlots: BigInt(2), judgeSlots: BigInt(3), spenderMayWaive: false },
    };
    const text = Buffer.from(budgetQrCommitmentMessage(c)).toString("utf8");
    expect(text.split("\n")[0]).toBe("Reddi Agent Protocol: Budget terms committed by address v2");
    expect(text).not.toMatch(/^(budget|alerts email|alerts webhook|agent key hash|issued at): /m);
    expect(text).toContain(`qr ticket: ${"a".repeat(32)}`);
    expect(budgetQrCommitmentNonce(c)).toHaveLength(16);
    expect(budgetQrCommitmentNonce({ ...c, ticket: "b".repeat(32) }).equals(budgetQrCommitmentNonce(c))).toBe(false);
    expect(budgetQrCommitmentNonce({ ...c, terms: { ...c.terms, total: BigInt(11) } }).equals(budgetQrCommitmentNonce(c))).toBe(false);
  });
});

describe("Budget QR: the page finds its Budget (RAP-TUT-PAY-S1)", () => {
  /** `opened`: the Budget addresses that exist on chain under RAP's program. */
  function chainWith(txs: { signature: string; err?: unknown; payer: string | null }[], opened: string[] = []): BudgetQrChain {
    return {
      async getSignaturesForAddress() {
        return txs.map((t) => ({ signature: t.signature, err: t.err ?? null }));
      },
      async feePayerOf(signature) {
        return txs.find((t) => t.signature === signature)?.payer ?? null;
      },
      async ownerOf(address) {
        return opened.includes(address.toBase58()) ? PROGRAM.toBase58() : null;
      },
    };
  }

  it("waits until a transaction names the reference, then answers the record the wallet's scan made", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const built = await scan(prepared.ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    expect(await findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain: chainWith([]), nowMs: NOW_MS, env: ENV })).toEqual({ ok: true, state: "waiting" });
    const found = await findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain: chainWith([{ signature: "failed", err: { x: 1 }, payer: wallet.toBase58() }, { signature: "s1", payer: wallet.toBase58() }], [built.budget]), nowMs: NOW_MS + 60_000, env: ENV });
    expect(found).toEqual({ ok: true, state: "found", id: built.id, budget: built.budget, payer: wallet.toBase58() });
    // Still found a little after the QR ends; not long after.
    const late = NOW_MS + (BUDGET_QR_TICKET_SECONDS + BUDGET_QR_FIND_GRACE_SECONDS) * 1000 + 1;
    expect(await findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain: chainWith([{ signature: "s1", payer: wallet.toBase58() }]), nowMs: late, env: ENV })).toMatchObject({ ok: false, code: "qr_expired" });
  });

  it("is not fooled by a stranger's transaction naming the reference, landed before or after the payer's open (security review A-03, B-02)", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const built = await scan(prepared.ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    const stranger = Keypair.generate().publicKey.toBase58();
    const find = (chain: BudgetQrChain) => findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain, nowMs: NOW_MS + 60_000, env: ENV });
    // Newest first: the stranger's transaction lands just after the payer's open.
    expect(await find(chainWith([{ signature: "junk", payer: stranger }, { signature: "s1", payer: wallet.toBase58() }], [built.budget]))).toEqual({ ok: true, state: "found", id: built.id, budget: built.budget, payer: wallet.toBase58() });
    // The payer's wallet named the reference but no Budget is open at the address: keep waiting.
    expect(await find(chainWith([{ signature: "s1", payer: wallet.toBase58() }]))).toEqual({ ok: true, state: "waiting" });
    expect(await find(chainWith([{ signature: "junk", payer: stranger }]))).toEqual({ ok: true, state: "waiting" });
  });

  it("still finds the payer's open under any number of newer transactions from strangers, and stops after a few fee payers", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const built = await scan(prepared.ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    const find = (chain: BudgetQrChain) => findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain, nowMs: NOW_MS + 60_000, env: ENV });
    const strangers = (n: number) => Array.from({ length: n }, (_, i) => ({ signature: `junk${i}`, payer: Keypair.generate().publicKey.toBase58() }));
    // Newest first: 200 strangers' transactions landed after the payer's open, which is the oldest.
    const flooded = chainWith([...strangers(200), { signature: "s1", payer: wallet.toBase58() }], [built.budget]);
    const read: string[] = [];
    const counting: BudgetQrChain = { ...flooded, feePayerOf: (signature) => (read.push(signature), flooded.feePayerOf(signature)) };
    expect(await find(counting)).toEqual({ ok: true, state: "found", id: built.id, budget: built.budget, payer: wallet.toBase58() });
    expect(read).toEqual(["s1"]);
    // Nothing opened: the lookup gives up after BUDGET_QR_FIND_PAYERS different fee payers instead of reading them all.
    const none = chainWith(strangers(200));
    const tried: string[] = [];
    expect(await find({ ...none, feePayerOf: (signature) => (tried.push(signature), none.feePayerOf(signature)) })).toEqual({ ok: true, state: "waiting" });
    expect(tried).toHaveLength(BUDGET_QR_FIND_PAYERS);
    // It asks the RPC for as many as one request gives.
    let limit = 0;
    await find({ ...none, getSignaturesForAddress: async (_address, options) => ((limit = options.limit), []) });
    expect(limit).toBe(BUDGET_QR_FIND_SIGNATURES);
  });
});

describe("Budget QR: open limits", () => {
  it("counts a QR record only once its Budget is open, so a stranger cannot fill a wallet's slots or the network's (security review A-05, B-04)", async () => {
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const env = { BUDGET_MAX_OPEN_PER_PAYER: "1" };
    expect(openBudgetLimits("solana-devnet", env).perPayer).toBe(1);
    const built = await scan(prepare().ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    expect(await openBudgetRoom({ store: d.store, network: "solana-devnet", payer: wallet.toBase58(), env })).toBeUndefined();
    expect(await openBudgetRoom({ store: d.store, network: "solana-devnet", payer: wallet.toBase58(), env: { BUDGET_MAX_OPEN_RELAY: "1" } })).toBeUndefined();
    const record = (await d.store.byId(built.id))!;
    await d.store.update({ ...record, status: "open", version: record.version + 1 });
    expect(await openBudgetRoom({ store: d.store, network: "solana-devnet", payer: wallet.toBase58(), env })).toMatchObject({ code: "payer_budgets_full" });
    expect(await openBudgetRoom({ store: d.store, network: "solana-devnet", payer: wallet.toBase58(), env: { BUDGET_MAX_OPEN_RELAY: "1" } })).toMatchObject({ code: "budgets_full" });
  });
});
