// Runs the project's own apps/web/e2e suite unchanged, against the isolated
// analytics test servers, in the browsers installed on this machine.
import { defineConfig, devices } from "@playwright/test";

const E2E = "C:/fpwt/FINALPRO-v1-local/apps/web/e2e";

export default defineConfig({
  testDir: E2E,
  globalSetup: `${E2E}/global-setup.ts`,
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: "C:/fpwt/via-analytics-test/pw-results",
  use: { baseURL: process.env.PW_WEB_BASE_URL, trace: "retain-on-failure" },
  projects: [
    { name: "chrome", use: { ...devices["Desktop Chrome"], channel: "chrome" } },
    { name: "msedge", use: { ...devices["Desktop Edge"], channel: "msedge" } },
  ],
});
