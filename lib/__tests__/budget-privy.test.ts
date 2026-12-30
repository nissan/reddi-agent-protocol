import { cardFundingDestination, privyBudgetConfig, SOL_MINT, SOLANA_CAIP2 } from "@/lib/budget/privy";

const WALLET = "79ptKGKeomRRVvXowkghyH8iykDuMXRLvaQNCsG2Ppwi";

describe("privyBudgetConfig", () => {
  it("is off without an app id", () => {
    expect(privyBudgetConfig({}, false)).toBeNull();
    expect(privyBudgetConfig({ appId: "  " }, true)).toBeNull();
  });

  it("refuses an app id that is not a plain id", () => {
    expect(privyBudgetConfig({ appId: "abc" }, false)).toBeNull();
    expect(privyBudgetConfig({ appId: "cm0abc<script>" }, false)).toBeNull();
  });

  it("turns the sign-in wallet on with a valid id", () => {
    expect(privyBudgetConfig({ appId: "cm4xyz0abc123def" }, false)).toEqual({ appId: "cm4xyz0abc123def", cardFunding: false });
  });

  it("offers card funding only on mainnet with the switch on", () => {
    expect(privyBudgetConfig({ appId: "cm4xyz0abc123def", cardFunding: "on" }, false)?.cardFunding).toBe(false);
    expect(privyBudgetConfig({ appId: "cm4xyz0abc123def", cardFunding: "yes" }, true)?.cardFunding).toBe(false);
    expect(privyBudgetConfig({ appId: "cm4xyz0abc123def", cardFunding: "on" }, true)?.cardFunding).toBe(true);
  });
});

describe("cardFundingDestination", () => {
  const on = { appId: "cm4xyz0abc123def", cardFunding: true };
  const off = { appId: "cm4xyz0abc123def", cardFunding: false };

  it("buys SOL on mainnet for the sign-in wallet", () => {
    expect(cardFundingDestination(on, WALLET)).toEqual({ address: WALLET, chain: SOLANA_CAIP2.mainnet, asset: SOL_MINT });
  });

  it("is null when card funding is off or there is no wallet", () => {
    expect(cardFundingDestination(off, WALLET)).toBeNull();
    expect(cardFundingDestination(null, WALLET)).toBeNull();
    expect(cardFundingDestination(on, null)).toBeNull();
  });
});
