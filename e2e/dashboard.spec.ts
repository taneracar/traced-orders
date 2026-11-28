import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";


test("overview shows every service's routes, SLO cards and traces", async ({ page }) => {
  await page.goto("/");
  const table = page.locator("#red tbody");
  for (const svc of ["orders", "inventory", "payments"]) {
    await expect(table.getByText(svc, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  }
  await expect(table.getByText("POST /orders")).toBeVisible();
  await expect(page.getByTestId("slo-page-availability")).toContainText("burn 1m");
  await expect(page.getByTestId("slo-ticket-latency")).toBeVisible();
  await expect(page.locator("#traces a").first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("#outcomes")).toContainText("placed");
});

test("a trace opens as a waterfall that spans all three services", async ({ page }) => {
  await page.goto("/");
  const placed = page.locator("#traces a").filter({ has: page.locator(".status", { hasText: "201" }) }).first();
  await placed.waitFor({ timeout: 15_000 });
  await placed.click();
  await expect(page).toHaveURL(/\/trace\/[0-9a-f]{32}$/);
  const spans = page.locator("#waterfall .span");
  await spans.first().waitFor();
  // 6 spans normally; 8 when the charge was retried (two client + two server spans)
  const n = await spans.count();
  expect([6, 8]).toContain(n);
  for (const svc of ["orders", "inventory", "payments"]) {
    await expect(page.locator("#waterfall .svc", { hasText: svc }).first()).toBeVisible();
  }
  await spans.first().locator("summary").click();
  await expect(spans.first().locator(".attrs")).toContainText("http.route");

  // deep link survives a reload; back returns to the list
  await page.reload();
  await expect(spans).toHaveCount(n);
  await page.getByRole("link", { name: "← All traces" }).click();
  await expect(page.locator("#overview-view")).toBeVisible();
});

test("error filter keeps only traces that contain an error span", async ({ page }) => {
  await page.goto("/");
  await page.locator("#traces a").first().waitFor({ timeout: 15_000 });
  await page.getByLabel("Has error spans").check();
  // An error span can sit inside a trace that still ended well (a retried 503,
  // or a 402 from payments), so check the trace flag, not the root status.
  await expect(async () => {
    const links = page.locator("#traces a");
    const total = await links.count();
    expect(await page.locator("#traces a.err").count()).toBe(total);
  }).toPass({ timeout: 5_000 });
});

test("unknown trace id shows a not-found message", async ({ page }) => {
  await page.goto(`/trace/${"0".repeat(32)}`);
  await expect(page.getByRole("heading", { name: "Trace not found" })).toBeVisible();
});

for (const scheme of ["dark", "light"] as const) {
  test(`no axe WCAG A/AA violations (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    await page.locator("#traces a").first().waitFor({ timeout: 15_000 });
    const overview = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    expect(overview.violations).toEqual([]);
    await page.locator("#traces a").first().click();
    await page.locator("#waterfall .span").first().waitFor();
    await page.locator("#waterfall summary").first().click();
    const trace = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    expect(trace.violations).toEqual([]);
  });
}

test("no horizontal page overflow", async ({ page }) => {
  await page.goto("/");
  await page.locator("#traces a").first().waitFor({ timeout: 15_000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.locator("#traces a").first().click();
  await page.locator("#waterfall .span").first().waitFor();
  const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow2).toBeLessThanOrEqual(0);
});
