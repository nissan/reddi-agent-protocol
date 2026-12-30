/**
 * After a card buys SOL for the sign-in wallet (lib/budget/privy.ts), swap
 * all but a little of it into the Budget's token with Jupiter's Swap API
 * (owner decision, 30 Dec 2026). What is kept pays the network fees and the
 * Budget account's deposit (about 0.006 SOL to open, returned at close) and
 * the later approve and close transactions.
 *
 * The browser asks Jupiter directly (keyless, CORS open), checks the
 * transaction before the wallet signs it, and sends the signed transaction
 * back to Jupiter's /execute, which lands it. Mainnet only: Jupiter has no
 * devnet.
 */

import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { SOL_MINT } from "@/lib/budget/privy";

export const JUPITER_SWAP_API = "https://api.jup.ag/swap/v2";
/** SOL left in the wallet after the swap: 0.015 SOL. */
export const KEEP_LAMPORTS = BigInt(15_000_000);
/** Below this much spare SOL (0.01) the page offers no swap. */
export const MIN_SWAP_LAMPORTS = BigInt(10_000_000);

/** Lamports to swap from a balance, keeping KEEP_LAMPORTS; null when too little is spare. */
export function swapLamports(balance: bigint): bigint | null {
  const spare = balance - KEEP_LAMPORTS;
  return spare >= MIN_SWAP_LAMPORTS ? spare : null;
}

/**
 * The /order request. JupiterZ (RFQ) is excluded: its transactions carry a
 * market maker's signature and fee payer, and the page signs only a
 * transaction the wallet alone signs and pays for. Version 0 because the
 * page signs with @solana/web3.js v1.
 */
export function swapOrderUrl(wallet: string, lamports: bigint, outputMint: string): string {
  const params = new URLSearchParams({
    inputMint: SOL_MINT,
    outputMint,
    amount: lamports.toString(),
    taker: wallet,
    excludeRouters: "jupiterz",
    maxSupportedTransactionVersion: "0",
  });
  return `${JUPITER_SWAP_API}/order?${params.toString()}`;
}

export type SwapOrder = { transaction?: string; requestId?: string; outAmount?: string; inAmount?: string; errorCode?: number; errorMessage?: string; router?: string };

/**
 * Why the order's transaction must not be signed, or null when it may be:
 * it must be the order for this swap, a version 0 transaction that this
 * wallet pays for and is the only signer of.
 */
export function checkSwapOrder(order: SwapOrder, expect: { wallet: string; lamports: bigint }): string | null {
  if (!order.transaction || !order.requestId) return order.errorMessage ? `Jupiter could not build the swap: ${order.errorMessage}` : "Jupiter returned no swap to sign.";
  if (order.inAmount !== undefined && order.inAmount !== expect.lamports.toString()) return "Jupiter answered for a different amount.";
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
  } catch {
    return "Jupiter's swap could not be read.";
  }
  if (tx.version !== 0) return "Jupiter's swap is not a version 0 transaction.";
  const keys = tx.message.staticAccountKeys;
  const wallet = new PublicKey(expect.wallet);
  if (!keys[0]?.equals(wallet)) return "Jupiter's swap is not paid for by your wallet.";
  if (tx.message.header.numRequiredSignatures !== 1) return "Jupiter's swap needs another signer.";
  return null;
}

export type SwapExecute = { status?: string; signature?: string; code?: number; totalOutputAmount?: string; outputAmountResult?: string; error?: string };
