import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { matchesStoredHash, type JsonValue } from "./hash.js";
import type { ReddiQuote } from "./schemas.js";

type Step = { hash: string; state: "pending" } | { hash: string; state: "done"; value: unknown };
type StoreData = {
  steps: Record<string, Step>;
  quotes: ReddiQuote[];
  idempotency: Record<string, { quoteId: string; requestHash: string }>;
  devnetReceipts: DevnetReceipt[];
  devnetIdempotency: Record<string, { receiptId: string; quoteId: string; requestHash: string }>;
  x402SpecialistReceipts: X402SpecialistReceipt[];
  x402SpecialistIdempotency: Record<string, { receiptId: string; requestHash: string }>;
};

export type DevnetReceipt = {
  schemaVersion: "reddi.rap-mcp-bridge.devnet-payment-receipt.v1";
  receiptId: string;
  quoteId: string;
  createdAt: string;
  boundary: "solana-devnet-only-no-mainnet-no-specialist-http-invocation";
  quoteTermsHash: string;
  spendCapLamports: number;
  amounts: { downstreamAmountLamports: number; protocolFeeBps: 5; protocolFeeLamports: number; totalDebitLamports: number; payerTopUpLamports: number; specialistTopUpLamports: number; treasuryTopUpLamports: number; totalFunderAndPaymentSpendLamports: number };
  funding: Record<string, unknown>;
  wallets: { payer: string; specialist: string; protocolTreasury: string; funder: string };
  balances: Record<string, unknown>;
  transactions: { downstreamSignature: string; feeSignature: string };
  verification: { devnetPaymentSemantics: "pass" | "fail"; mainnetSettlement: "not_applicable" };
  disclosureLedgerEntry: Record<string, unknown>;
};

export type X402SpecialistReceipt = {
  schemaVersion: "reddi.rap-mcp-bridge.x402-specialist-call-receipt.v1";
  receiptId: string;
  createdAt: string;
  boundary: "solana-devnet-only-no-mainnet";
  endpoint: string;
  requestHash: string;
  paymentReceipt: Record<string, unknown>;
  response: { status: 200; bodyHash: string; outputPreview: string };
  verification: { specialistHttpCompletion: "pass"; mainnetSettlement: "not_applicable" };
};

const EMPTY: StoreData = { steps: {}, quotes: [], idempotency: {}, devnetReceipts: [], devnetIdempotency: {}, x402SpecialistReceipts: [], x402SpecialistIdempotency: {} };

export class BridgeStore {
  constructor(private readonly dir: string) {}

  private path() { return join(this.dir, "store.json"); }

  read(): StoreData {
    let raw: string;
    try {
      raw = readFileSync(this.path(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const empty = structuredClone(EMPTY);
        for (const index of [empty.idempotency, empty.devnetIdempotency, empty.x402SpecialistIdempotency]) Object.setPrototypeOf(index, null);
        return empty;
      }
      throw new Error("bridge_store_unreadable", { cause: error });
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.quotes) || !parsed.idempotency) throw new Error("missing quote history");
      if (Object.hasOwn(parsed, "steps") && Object.keys(EMPTY).some(key => !Object.hasOwn(parsed, key))) {
        throw new Error("incomplete checkpoint snapshot");
      }
      const data: StoreData = { ...structuredClone(EMPTY), ...parsed };
      for (const key of Object.keys(EMPTY) as (keyof StoreData)[]) {
        const value = data[key];
        if (!value || typeof value !== "object" || Array.isArray(value) !== Array.isArray(EMPTY[key])) throw new Error(key);
      }
      for (const [index, rows] of [
        [data.devnetIdempotency, data.devnetReceipts],
        [data.x402SpecialistIdempotency, data.x402SpecialistReceipts],
      ] as const) {
        const ids = new Set(rows.map(r => r.receiptId));
        const refs = Object.values(index);
        if (refs.some(r => !r.requestHash || !ids.has(r.receiptId)) || new Set(refs.map(r => r.receiptId)).size !== ids.size) {
          throw new Error("inconsistent receipt history");
        }
      }
      for (const step of Object.values(data.steps)) {
        if (!step.hash || !(step.state === "pending" || (step.state === "done" && "value" in step))) throw new Error("invalid checkpoint");
      }
      for (const index of [data.idempotency, data.devnetIdempotency, data.x402SpecialistIdempotency]) {
        Object.setPrototypeOf(index, null);
      }
      return data;
    } catch (error) {
      throw new Error("bridge_store_invalid", { cause: error });
    }
  }

  // Only synchronous snapshot changes hold the lock. Never hold it across an RPC.
  private change<T>(update: (data: StoreData) => T): T {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const lock = this.path() + ".lock";
    const temp = this.path() + "." + randomUUID();
    mkdirSync(lock, { mode: 0o700 });
    try {
      const data = this.read();
      const result = update(data);
      writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, this.path());
      return result;
    } finally {
      try { rmSync(temp, { force: true }); } finally { rmdirSync(lock); }
    }
  }

  previous<T>(name: string, hash: string): T | undefined {
    const step = this.read().steps[createHash("sha256").update(name).digest("hex")];
    if (step && step.hash !== hash) throw new Error("idempotency_key_conflict");
    if (step?.state === "pending") throw new Error("payment_reconciliation_required");
    return step?.value as T | undefined;
  }

  checkpoint<T>(name: string, hash: string, value: T): T {
    const key = createHash("sha256").update(name).digest("hex");
    return this.change(data => {
      const step = data.steps[key];
      if (step && step.hash !== hash) throw new Error("idempotency_key_conflict");
      if (step?.state === "pending") throw new Error("payment_reconciliation_required");
      if (step) return step.value as T;
      data.steps[key] = { state: "done", hash, value };
      return value;
    });
  }

  // Persist intent before submitting. A lost RPC response must never trigger another send.
  async once<T>(name: string, hash: string, send: () => Promise<T>): Promise<T> {
    const key = createHash("sha256").update(name).digest("hex");
    const prior = this.change(data => {
      const step = data.steps[key];
      if (step && step.hash !== hash) throw new Error("idempotency_key_conflict");
      if (step?.state === "pending") throw new Error("payment_reconciliation_required");
      if (!step) data.steps[key] = { state: "pending", hash };
      return step;
    });
    if (prior) return prior.value as T;
    const value = await send();
    this.change(data => { data.steps[key] = { state: "done", hash, value }; });
    return value;
  }

  upsertQuote(quote: ReddiQuote, idempotencyKey?: string, requestHash = quote.termsHash, input?: JsonValue): ReddiQuote {
    return this.change(data => {
      if (idempotencyKey && data.idempotency[idempotencyKey]) {
        const prior = data.idempotency[idempotencyKey];
        if (prior.requestHash !== requestHash && (input === undefined || !matchesStoredHash(prior.requestHash, input))) {
          throw new Error("idempotency_key_conflict");
        }
        const existing = data.quotes.find((candidate) => candidate.quoteId === prior.quoteId);
        if (existing) return existing;
      }
      data.quotes.push(quote);
      if (idempotencyKey) data.idempotency[idempotencyKey] = { quoteId: quote.quoteId, requestHash };
      return quote;
    });
  }

  getQuote(quoteId: string): ReddiQuote | undefined {
    return this.read().quotes.find((quote) => quote.quoteId === quoteId);
  }

  listQuotes(ids: string[]): ReddiQuote[] {
    const data = this.read();
    if (ids.length === 0) return data.quotes.slice(-10);
    const wanted = new Set(ids);
    return data.quotes.filter((quote) => wanted.has(quote.quoteId));
  }

  getDevnetReceiptByIdempotency(idempotencyKey: string): { requestHash: string; receipt: DevnetReceipt } | undefined {
    const data = this.read();
    const prior = data.devnetIdempotency[idempotencyKey];
    if (!prior) return undefined;
    const receipt = data.devnetReceipts.find((candidate) => candidate.receiptId === prior.receiptId);
    return receipt ? { requestHash: prior.requestHash, receipt } : undefined;
  }

  upsertDevnetReceipt(idempotencyKey: string, requestHash: string, receipt: DevnetReceipt): DevnetReceipt {
    return this.change(data => {
      const same = data.devnetIdempotency[idempotencyKey];
      if (same) {
        if (same.requestHash !== requestHash) throw new Error("idempotency_key_conflict");
        return data.devnetReceipts.find(r => r.receiptId === same.receiptId)!;
      }
      if (data.devnetReceipts.some((candidate) => candidate.quoteId === receipt.quoteId)) {
        throw new Error("quote_already_paid");
      }
      data.devnetReceipts.push(receipt);
      data.devnetIdempotency[idempotencyKey] = { receiptId: receipt.receiptId, quoteId: receipt.quoteId, requestHash };
      return receipt;
    });
  }

  listDevnetReceipts(quoteId: string): DevnetReceipt[] {
    return this.read().devnetReceipts.filter((receipt) => receipt.quoteId === quoteId);
  }

  getX402SpecialistReceiptByIdempotency(idempotencyKey: string): { requestHash: string; receipt: X402SpecialistReceipt } | undefined {
    const data = this.read();
    const prior = data.x402SpecialistIdempotency[idempotencyKey];
    if (!prior) return undefined;
    const receipt = data.x402SpecialistReceipts.find((candidate) => candidate.receiptId === prior.receiptId);
    return receipt ? { requestHash: prior.requestHash, receipt } : undefined;
  }

  getX402SpecialistReceipt(receiptId: string): X402SpecialistReceipt | undefined {
    return this.read().x402SpecialistReceipts.find((receipt) => receipt.receiptId === receiptId);
  }

  listX402SpecialistReceipts(ids: string[]): X402SpecialistReceipt[] {
    const data = this.read();
    if (ids.length === 0) return data.x402SpecialistReceipts.slice(-10);
    const wanted = new Set(ids);
    return data.x402SpecialistReceipts.filter((receipt) => wanted.has(receipt.receiptId));
  }

  upsertX402SpecialistReceipt(idempotencyKey: string, requestHash: string, receipt: X402SpecialistReceipt): X402SpecialistReceipt {
    return this.change(data => {
      if (data.x402SpecialistIdempotency[idempotencyKey]) {
        const prior = data.x402SpecialistIdempotency[idempotencyKey];
        if (prior.requestHash !== requestHash) throw new Error("idempotency_key_conflict");
        const existing = data.x402SpecialistReceipts.find((candidate) => candidate.receiptId === prior.receiptId);
        if (existing) return existing;
      }
      data.x402SpecialistReceipts.push(receipt);
      data.x402SpecialistIdempotency[idempotencyKey] = { receiptId: receipt.receiptId, requestHash };
      return receipt;
    });
  }
}
