import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  clusterApiUrl,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import type { BridgeConfig } from "../config.js";
import { matchesStoredHash, sha256Json } from "../hash.js";
import type { ReddiQuote } from "../schemas.js";
import type { BridgeStore, DevnetReceipt } from "../store.js";

const DEFAULT_DEVNET_RPC_URL = clusterApiUrl("devnet");
const DEFAULT_MAX_TOTAL_DEBIT_LAMPORTS = 3_300_000;
const APPROVAL_PHRASE = "EXECUTE_DEVNET_RAP_PAYMENT";

function keypairFor(profileId: string): Keypair {
  const seed = createHash("sha256").update(`reddi-rap-mcp-bridge-devnet-mcp:${profileId}`).digest().subarray(0, 32);
  return Keypair.fromSeed(seed);
}

function loadKeypair(path: string | undefined): Keypair | null {
  if (!path || !existsSync(path)) return null;
  const secret = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]);
  return Keypair.fromSecretKey(secret);
}

function decimalAmountToLamports(amount: string): number {
  const [wholeRaw, fracRaw = ""] = amount.split(".");
  const whole = Number(wholeRaw || "0");
  if (!Number.isSafeInteger(whole) || whole < 0) throw new Error("invalid_quote_amount");
  const frac = (fracRaw + "000000000").slice(0, 9);
  const lamports = whole * LAMPORTS_PER_SOL + Number(frac);
  if (!Number.isSafeInteger(lamports) || lamports <= 0) throw new Error("invalid_quote_amount");
  return lamports;
}

function feeLamportsFor(amountLamports: number): number {
  return Math.round((amountLamports * 5) / 10_000);
}

function quoteDevnetProfile(quote: ReddiQuote) {
  return {
    payer: keypairFor(`payer:${quote.quoteId}`),
    specialist: keypairFor(`specialist:${quote.specialist.walletAddress}:${quote.quoteId}`),
    treasury: keypairFor(`treasury:${quote.quoteId}`),
  };
}

function assertDevnetConfigured(config: BridgeConfig) {
  if (config.policyMode !== "devnet") throw new Error("devnet_mode_not_enabled");
  if (!config.devnetProofApproved) throw new Error("devnet_payment_requires_RAP_MCP_DEVNET_PROOF_APPROVED=1");
  if (!config.devnetFunderKeypairPath) throw new Error("devnet_payment_requires_RAP_MCP_DEVNET_FUNDER_KEYPAIR");
}

function assertDevnetQuote(quote: ReddiQuote) {
  if (quote.terms.network !== "solana-devnet") {
    throw new Error("quote_not_devnet_eligible");
  }
  if (quote.terms.currency !== "SOL") {
    throw new Error("quote_currency_must_be_SOL_for_devnet_lamport_payment");
  }
  if (quote.binding !== false || quote.quoteAuthority !== "bridge_synthetic") {
    throw new Error("unsupported_quote_authority");
  }
}

function requestHash(input: { quoteId: string; maxTotalDebitLamports: number; approvalPhrase: string }): string {
  return sha256Json(input);
}

async function transfer(connection: Connection, from: Keypair, to: PublicKey, lamports: number) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports }));
  return sendAndConfirmTransaction(connection, tx, [from], { commitment: "confirmed" });
}

export async function prepareDevnetPayment(args: { quoteId: string; maxTotalDebitLamports?: number }, config: BridgeConfig, store: BridgeStore) {
  assertDevnetConfigured(config);
  const quote = store.getQuote(args.quoteId);
  if (!quote) throw new Error("quote_not_found");
  assertDevnetQuote(quote);
  const funder = loadKeypair(config.devnetFunderKeypairPath);
  if (!funder) throw new Error("devnet_funder_keypair_unavailable");
  const connection = new Connection(config.devnetRpcUrl || DEFAULT_DEVNET_RPC_URL, "confirmed");
  const { payer, specialist, treasury } = quoteDevnetProfile(quote);
  const downstreamAmountLamports = decimalAmountToLamports(quote.terms.amount);
  const protocolFeeLamports = feeLamportsFor(downstreamAmountLamports);
  const totalDebitLamports = downstreamAmountLamports + protocolFeeLamports;
  const cap = Math.min(args.maxTotalDebitLamports ?? config.devnetMaxTotalDebitLamports ?? DEFAULT_MAX_TOTAL_DEBIT_LAMPORTS, config.devnetMaxTotalDebitLamports ?? DEFAULT_MAX_TOTAL_DEBIT_LAMPORTS);
  const rentSafetyLamports = 1_000_000;
  const payerLamports = await connection.getBalance(payer.publicKey);
  const specialistLamports = await connection.getBalance(specialist.publicKey);
  const protocolTreasuryLamports = await connection.getBalance(treasury.publicKey);
  const funderLamports = await connection.getBalance(funder.publicKey);
  const payerTopUpLamports = Math.max(0, rentSafetyLamports + totalDebitLamports + 20_000 - payerLamports);
  const specialistTopUpLamports = Math.max(0, rentSafetyLamports - specialistLamports);
  const treasuryTopUpLamports = Math.max(0, rentSafetyLamports - protocolTreasuryLamports);
  const totalFunderAndPaymentSpendLamports = totalDebitLamports + payerTopUpLamports + specialistTopUpLamports + treasuryTopUpLamports;
  return {
    schemaVersion: "reddi.rap-mcp-bridge.devnet-payment-readiness.v1",
    quoteId: quote.quoteId,
    boundary: "solana-devnet-only-no-mainnet-no-specialist-http-invocation",
    rpcUrl: config.devnetRpcUrl || DEFAULT_DEVNET_RPC_URL,
    capLamports: cap,
    spendCapRespected: totalFunderAndPaymentSpendLamports <= cap,
    funderWallet: funder.publicKey.toBase58(),
    wallets: {
      payer: payer.publicKey.toBase58(),
      specialist: specialist.publicKey.toBase58(),
      protocolTreasury: treasury.publicKey.toBase58(),
    },
    balances: {
      payerLamports,
      specialistLamports,
      protocolTreasuryLamports,
      funderLamports,
    },
    amounts: { downstreamAmountLamports, protocolFeeBps: 5, protocolFeeLamports, totalDebitLamports, payerTopUpLamports, specialistTopUpLamports, treasuryTopUpLamports, totalFunderAndPaymentSpendLamports },
    executeRequiresApprovalPhrase: APPROVAL_PHRASE,
  };
}

export async function executeDevnetPayment(args: { quoteId: string; idempotencyKey: string; maxTotalDebitLamports: number; approvalPhrase: string }, config: BridgeConfig, store: BridgeStore, deps?: { connection?: Connection; send?: typeof transfer }): Promise<DevnetReceipt> {
  assertDevnetConfigured(config);
  if (args.approvalPhrase !== APPROVAL_PHRASE) throw new Error("missing_devnet_execution_approval_phrase");
  const quote = store.getQuote(args.quoteId);
  if (!quote) throw new Error("quote_not_found");
  assertDevnetQuote(quote);
  const input = { quoteId: args.quoteId, maxTotalDebitLamports: args.maxTotalDebitLamports, approvalPhrase: args.approvalPhrase };
  const inputHash = requestHash(input);
  const existing = store.getDevnetReceiptByIdempotency(args.idempotencyKey);
  if (existing) {
    if (!matchesStoredHash(existing.requestHash, input)) throw new Error("idempotency_key_conflict");
    return existing.receipt;
  }
  const funder = loadKeypair(config.devnetFunderKeypairPath);
  if (!funder) throw new Error("devnet_funder_keypair_unavailable");
  const connection = deps?.connection ?? new Connection(config.devnetRpcUrl || DEFAULT_DEVNET_RPC_URL, "confirmed");
  const { payer, specialist, treasury } = quoteDevnetProfile(quote);
  const downstreamAmountLamports = decimalAmountToLamports(quote.terms.amount);
  const protocolFeeLamports = feeLamportsFor(downstreamAmountLamports);
  const totalDebitLamports = downstreamAmountLamports + protocolFeeLamports;
  const cap = Math.min(args.maxTotalDebitLamports, config.devnetMaxTotalDebitLamports ?? DEFAULT_MAX_TOTAL_DEBIT_LAMPORTS);

  if (store.listDevnetReceipts(quote.quoteId).length > 0) throw new Error("quote_already_paid");

  const rentSafetyLamports = 1_000_000;
  const payerMinimumLamports = rentSafetyLamports + totalDebitLamports + 20_000;
  const prefix = "sol:" + quote.quoteId + ":";
  const binding = sha256Json({ inputHash, key: args.idempotencyKey, terms: quote.termsHash, funder: funder.publicKey.toBase58() });
  type Plan = { payerTopUpLamports: number; specialistTopUpLamports: number; treasuryTopUpLamports: number };
  const planned = store.previous<Plan>(prefix + "plan", binding) ?? {
    payerTopUpLamports: Math.max(0, payerMinimumLamports - await connection.getBalance(payer.publicKey)),
    specialistTopUpLamports: Math.max(0, rentSafetyLamports - await connection.getBalance(specialist.publicKey)),
    treasuryTopUpLamports: Math.max(0, rentSafetyLamports - await connection.getBalance(treasury.publicKey)),
  };
  const total = (p: Plan) => totalDebitLamports + p.payerTopUpLamports + p.specialistTopUpLamports + p.treasuryTopUpLamports;
  if (total(planned) > cap) throw new Error(`devnet_spend_cap_exceeded:${total(planned)}>${cap}`);
  store.checkpoint("sol-key:" + args.idempotencyKey, inputHash, true);
  const plan = store.checkpoint(prefix + "plan", binding, planned);
  const { payerTopUpLamports, specialistTopUpLamports, treasuryTopUpLamports } = plan;
  const totalFunderAndPaymentSpendLamports = total(plan);
  if (totalFunderAndPaymentSpendLamports > cap) throw new Error("devnet_spend_cap_exceeded");

  const send = deps?.send ?? transfer;
  const leg = (name: string, from: Keypair, to: PublicKey, amount: number) =>
    store.once(prefix + name, binding, () => send(connection, from, to, amount));
  const fund = async (category: string, recipient: PublicKey, lamports: number) => {
    type Funding = { category: string; source: string; signature: string | null; lamports: number; balanceLamports: number };
    const key = prefix + "funding:" + category;
    return store.previous<Funding>(key, binding) ?? store.checkpoint(key, binding, {
      category, source: lamports ? "configured_funder_wallet" : "existing_balance",
      signature: lamports ? await leg(category, funder, recipient, lamports) : null,
      lamports, balanceLamports: await connection.getBalance(recipient),
    });
  };
  const payerFunding = await fund("payer_top_up", payer.publicKey, payerTopUpLamports);
  const specialistSetup = await fund("specialist_rent_safety", specialist.publicKey, specialistTopUpLamports);
  const treasurySetup = await fund("treasury_rent_safety", treasury.publicKey, treasuryTopUpLamports);
  const balances = async () => ({
    payerLamports: await connection.getBalance(payer.publicKey),
    specialistLamports: await connection.getBalance(specialist.publicKey),
    protocolTreasuryLamports: await connection.getBalance(treasury.publicKey),
  });
  const original = store.previous<Awaited<ReturnType<typeof balances>>>(prefix + "before", binding) ?? await balances();
  const before = store.checkpoint(prefix + "before", binding, original);
  const downstreamSignature = await leg("downstream", payer, specialist.publicKey, downstreamAmountLamports);
  const feeSignature = await leg("fee", payer, treasury.publicKey, protocolFeeLamports);
  const after = await balances();
  const receipt: DevnetReceipt = {
    schemaVersion: "reddi.rap-mcp-bridge.devnet-payment-receipt.v1",
    receiptId: `devnet_receipt_${createHash("sha256").update(`${quote.quoteId}:${args.idempotencyKey}`).digest("hex").slice(0, 24)}`,
    quoteId: quote.quoteId,
    createdAt: new Date().toISOString(),
    boundary: "solana-devnet-only-no-mainnet-no-specialist-http-invocation",
    quoteTermsHash: quote.termsHash,
    spendCapLamports: cap,
    amounts: { downstreamAmountLamports, protocolFeeBps: 5, protocolFeeLamports, totalDebitLamports, payerTopUpLamports, specialistTopUpLamports, treasuryTopUpLamports, totalFunderAndPaymentSpendLamports },
    funding: { payerFunding, specialistSetup, treasurySetup },
    wallets: {
      payer: payer.publicKey.toBase58(),
      specialist: specialist.publicKey.toBase58(),
      protocolTreasury: treasury.publicKey.toBase58(),
      funder: funder.publicKey.toBase58(),
    },
    balances: { before, after },
    transactions: { downstreamSignature, feeSignature },
    verification: {
      devnetPaymentSemantics: after.specialistLamports - before.specialistLamports === downstreamAmountLamports && after.protocolTreasuryLamports - before.protocolTreasuryLamports === protocolFeeLamports ? "pass" : "fail",
      mainnetSettlement: "not_applicable",
    },
    disclosureLedgerEntry: {
      entryId: `ledger_${quote.quoteId}`,
      quoteId: quote.quoteId,
      specialistWallet: specialist.publicKey.toBase58(),
      capability: quote.specialist.capability,
      payloadHash: quote.task.taskSummaryHash,
      network: "solana-devnet",
      verificationStatus: "devnet_verified",
      evidenceRefs: [quote.quoteId, quote.termsHash, downstreamSignature, feeSignature],
    },
  };
  return store.upsertDevnetReceipt(args.idempotencyKey, inputHash, receipt);
}

export async function verifyDevnetReceipt(args: { quoteId: string }, store: BridgeStore) {
  const receipts = store.listDevnetReceipts(args.quoteId);
  return {
    schemaVersion: "reddi.rap-mcp-bridge.devnet-verification.v1",
    quoteId: args.quoteId,
    verified: receipts.some((receipt) => receipt.verification.devnetPaymentSemantics === "pass"),
    boundary: "solana-devnet-only-no-mainnet",
    mainnetSettlement: "not_applicable",
    receipts,
  };
}
