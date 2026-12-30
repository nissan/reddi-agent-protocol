import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { checkSwapOrder, KEEP_LAMPORTS, MIN_SWAP_LAMPORTS, swapLamports, swapOrderUrl } from "@/lib/budget/card-swap";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BLOCKHASH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

function swapTx(payer: PublicKey, extraSigner?: PublicKey): string {
  const keys = [{ pubkey: payer, isSigner: true, isWritable: true }];
  if (extraSigner) keys.push({ pubkey: extraSigner, isSigner: true, isWritable: false });
  const ix = SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 });
  ix.keys.push(...keys.slice(1));
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions: [ix] }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

describe("swapLamports", () => {
  it("keeps 0.015 SOL and swaps the rest", () => {
    expect(swapLamports(BigInt(500_000_000))).toBe(BigInt(500_000_000) - KEEP_LAMPORTS);
  });

  it("offers no swap when less than 0.01 SOL is spare", () => {
    expect(swapLamports(KEEP_LAMPORTS + MIN_SWAP_LAMPORTS - BigInt(1))).toBeNull();
    expect(swapLamports(BigInt(0))).toBeNull();
    expect(swapLamports(KEEP_LAMPORTS + MIN_SWAP_LAMPORTS)).toBe(MIN_SWAP_LAMPORTS);
  });
});

describe("swapOrderUrl", () => {
  it("asks for SOL to the token, for this wallet, without JupiterZ, as version 0", () => {
    const url = new URL(swapOrderUrl("W1", BigInt(123), USDC));
    expect(url.origin + url.pathname).toBe("https://api.jup.ag/swap/v2/order");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      inputMint: "So11111111111111111111111111111111111111112",
      outputMint: USDC,
      amount: "123",
      taker: "W1",
      excludeRouters: "jupiterz",
      maxSupportedTransactionVersion: "0",
    });
  });
});

describe("checkSwapOrder", () => {
  const wallet = Keypair.generate().publicKey;
  const expect_ = { wallet: wallet.toBase58(), lamports: BigInt(50_000_000) };

  it("accepts a version 0 swap the wallet alone pays for and signs", () => {
    expect(checkSwapOrder({ transaction: swapTx(wallet), requestId: "r1", inAmount: "50000000" }, expect_)).toBeNull();
  });

  it("refuses a missing transaction and passes on Jupiter's reason", () => {
    expect(checkSwapOrder({ requestId: "r1" }, expect_)).toMatch(/no swap/);
    expect(checkSwapOrder({ transaction: "", requestId: "r1", errorMessage: "Insufficient funds" }, expect_)).toMatch(/Insufficient funds/);
  });

  it("refuses an order for another amount", () => {
    expect(checkSwapOrder({ transaction: swapTx(wallet), requestId: "r1", inAmount: "60000000" }, expect_)).toMatch(/different amount/);
  });

  it("refuses a swap paid for by someone else", () => {
    expect(checkSwapOrder({ transaction: swapTx(Keypair.generate().publicKey), requestId: "r1" }, expect_)).toMatch(/not paid for by your wallet/);
  });

  it("refuses a swap that needs another signer", () => {
    expect(checkSwapOrder({ transaction: swapTx(wallet, Keypair.generate().publicKey), requestId: "r1" }, expect_)).toMatch(/another signer/);
  });

  it("refuses bytes that are not a transaction", () => {
    expect(checkSwapOrder({ transaction: Buffer.from("nope").toString("base64"), requestId: "r1" }, expect_)).toMatch(/could not be read/);
  });
});
