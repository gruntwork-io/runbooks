import { defineConfig } from "@playwright/test"

/**
 * The rebuilt app's e2e specs. Each launches the build in app-out/ (`just
 * app-build`) with a user data folder of its own, so they run in parallel.
 * The old app's specs have their own configs.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  // What only a packaged app does: e2e/playwright.packaged.config.ts runs it.
  grepInvert: /(?:^|\s)@packaged-only(?=\s|$)/u,
  // Under X, the run stops before any launch unless the X server keeps a
  // connection it is setting up when its last client leaves.
  globalSetup: "./x-server.ts",
  // Beside this file, where CI uploads it from. Playwright empties it at the
  // start of each run, so a test's folders a killed worker left go then.
  outputDir: "test-results",
  timeout: 60_000,
  // A `test.only` left in a spec fails the run in CI, rather than running that one test in a green run.
  forbidOnly: !!process.env.CI,
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
})
