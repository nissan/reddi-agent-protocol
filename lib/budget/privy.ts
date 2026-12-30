/**
 * Sign-in wallet for people with no Solana wallet in their browser (Privy).
 *
 * A person signs in with email or Google and Privy makes them a Solana
 * wallet that they control: the key is held by Privy's isolated signer, not
 * by RAP, and the person can export it to Phantom or Solflare at any time.
 * The Budget page then uses it exactly like a browser wallet: the same two
 * signatures (relay authorization message, then the lock) and the same
 * transaction checks before anything is signed.
 *
 * Off unless the build has `NEXT_PUBLIC_PRIVY_APP_ID`. Paying by card
 * (Privy's funding flow: MoonPay for AUD, Stripe for USD and EUR) buys
 * SOL, and the page swaps what is not needed for fees into the Budget's
 * token with Jupiter. It is a
 * second switch, `NEXT_PUBLIC_BUDGET_CARD_FUNDING=on`, and only ever on the
 * mainnet build: card on-ramps sell real tokens and have no devnet.
 */

/** Privy app ids are public client ids: letters, digits, dashes, underscores. */
const APP_ID = /^[A-Za-z0-9_-]{8,64}$/;

export type PrivyBudgetConfig = {
  appId: string;
  /** Whether the page offers "Add money by card" for the sign-in wallet. */
  cardFunding: boolean;
};

/**
 * The sign-in wallet config for this build, or null when it is off. Read
 * from the public build env, so the browser and server agree.
 */
export function privyBudgetConfig(
  env: { appId?: string; cardFunding?: string },
  mainnet: boolean,
): PrivyBudgetConfig | null {
  const appId = env.appId?.trim();
  if (!appId || !APP_ID.test(appId)) return null;
  return { appId, cardFunding: mainnet && env.cardFunding?.trim() === "on" };
}

/** CAIP-2 ids Privy's funding flow takes for its destination chain. */
export const SOLANA_CAIP2 = {
  mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
} as const;

/** Native SOL as Privy's funding flow and Jupiter name it. */
export const SOL_MINT = "So11111111111111111111111111111111111111112";

/**
 * What the card flow is asked to buy: SOL on mainnet, sent to the sign-in
 * wallet (owner decision, 30 Dec 2026). Opening a Budget needs SOL for the
 * network fee and the Budget account's deposit, which a wallet filled with
 * USDC alone would not have; the page then swaps the SOL it does not need
 * into the Budget's token (lib/budget/card-swap.ts). Null when card funding
 * is off or there is no wallet.
 */
export function cardFundingDestination(
  config: PrivyBudgetConfig | null,
  wallet: string | null,
): { address: string; chain: `${string}:${string}`; asset: string } | null {
  if (!config?.cardFunding || !wallet) return null;
  return { address: wallet, chain: SOLANA_CAIP2.mainnet, asset: SOL_MINT };
}
