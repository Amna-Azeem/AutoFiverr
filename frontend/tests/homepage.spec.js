import { test, expect } from "@playwright/test";

test("FT-01: AutoFiverr homepage loads successfully", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveTitle(/AutoFiverr/i);
});
