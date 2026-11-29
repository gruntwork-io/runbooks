import { defineConfig } from "@playwright/test"

/**
 * The look harness (look.ts): screenshots of one runbook in today's app and
 * in the rebuilt app, for a reviewer to compare. `just look` runs it. It
 * asserts nothing about pixels, and e2e/playwright.config.ts does not run it.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "look.ts",
  outputDir: "test-results",
  // Two launches, each waiting for its runbook to draw.
  timeout: 240_000,
  workers: 1,
  reporter: [["list"]],
})
