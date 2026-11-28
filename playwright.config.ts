import { defineConfig, devices } from "@playwright/test";

const PORT = 4398;

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "npm run dev",
    env: { PORT: String(PORT) },
    url: `http://127.0.0.1:${PORT}/api/slo`,
    reuseExistingServer: !process.env.CI,
    timeout: 20_000,
  },
});
