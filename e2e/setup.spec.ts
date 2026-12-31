import { test, expect } from '@playwright/test'

test.describe('/setup page', () => {
  // Allow a cold Next dev compilation, then wait for the actual UI below.
  // Unrelated images and other load-event resources need not finish first.
  test.describe.configure({ timeout: 90_000 })
  test.beforeEach(async ({ page }) => {
    const response = await page.goto('/setup', { waitUntil: 'domcontentloaded', timeout: 75_000 })
    expect(response?.ok()).toBe(true)
  })

  test('loads with 5 workflow tabs', async ({ page }) => {
    await expect(page.getByRole('tab', { name: /connect/i })).toBeVisible()
    await expect(page.getByRole('tab', { name: /tools/i })).toBeVisible()
    await expect(page.getByRole('tab', { name: /skills/i })).toBeVisible()
    await expect(page.getByRole('tab', { name: /test/i })).toBeVisible()
    await expect(page.getByRole('tab', { name: /register/i })).toBeVisible()
  })

  test('connect tab shows endpoint URL input', async ({ page }) => {
    const endpointInput = page.locator('input[placeholder*="ngrok"]')
    await expect(endpointInput).toBeVisible()
    await expect(endpointInput).toHaveValue(/ngrok/)
  })

  test.skip('skills tab contains default Research Specialist skill', async ({ page }) => {
    await page.getByRole('tab', { name: /skills/i }).click()
    await expect(page.getByText(/Research Specialist/i).first()).toBeVisible()
  })

  test.skip('skills tab shows system prompt preview toggle', async ({ page }) => {
    await page.getByRole('tab', { name: /skills/i }).click()
    await expect(page.getByText(/Preview combined system prompt/i)).toBeVisible()
  })

  test.skip('register tab links to /register', async ({ page }) => {
    await page.getByRole('tab', { name: /register/i }).click()
    const registerLink = page.locator('a[href="/register"]').first()
    await expect(registerLink).toBeVisible()
    const href = await registerLink.getAttribute('href')
    expect(href).toContain('/register')
  })

  test.skip('Register CTA links to /register', async ({ page }) => {
    await page.getByRole('tab', { name: /register/i }).click()
    const registerLink = page.locator('a[href="/register"]').first()
    await expect(registerLink).toBeVisible()
    const href = await registerLink.getAttribute('href')
    expect(href).toContain('/register')
  })
})
