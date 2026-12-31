import { expect, test } from "@playwright/test";
import { connectMockWallet, enableMockWallet } from "./helpers/wallet";

test.describe("playwright wallet simulation", () => {
  // Allow cold compilation while keeping the wallet and screenshot assertions bounded.
  test.describe.configure({ timeout: 90_000 });
  test("shows connected wallet state for wallet-gated routes", async ({ page }) => {
    await enableMockWallet(page);
    const response = await page.goto("/planner", { waitUntil: "domcontentloaded", timeout: 75_000 });
    expect(response?.ok()).toBe(true);
    await connectMockWallet(page);

    await expect(page.getByText(/connect your wallet/i)).toHaveCount(0);
  });

  test("can capture wallet-gated onboarding screen without manual extension", async ({ page }) => {
    await enableMockWallet(page);
    const response = await page.goto("/onboarding", { waitUntil: "domcontentloaded", timeout: 75_000 });
    expect(response?.ok()).toBe(true);
    await connectMockWallet(page);

    await expect(page.getByRole("heading", { name: /^Run a provider$/i, level: 1 })).toBeVisible();

    await page.screenshot({
      path: "artifacts/playwright-wallet/onboarding-wallet-mock.png",
      fullPage: true,
    });
  });
});
