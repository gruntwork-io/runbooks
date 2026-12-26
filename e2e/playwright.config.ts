import path from "node:path"
import { defineConfig } from "@playwright/test"
import { forgetGitVariables } from "../scripts/forget-git-variables.ts"

forgetGitVariables()
process.loadEnvFile(path.join(import.meta.dirname, "..", ".env.test"))

const CI = !!process.env.CI

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  grepInvert: /(?:^|\s)@packaged-only(?=\s|$)/u,
  // Under X the run stops before any launch unless the server keeps a connection it is setting up.
  globalSetup: "./x-server.ts",
  // Playwright empties it at the start of each run, so folders a killed worker left go then.
  outputDir: "test-results",
  timeout: 60_000,
  forbidOnly: CI,
  // Test by test in CI alone: on a person's screen, two workers would share its clipboard.
  fullyParallel: CI,
  reporter:
    CI && process.platform !== "darwin"
      ? [["list"], ["./partReporter.ts"], ["./skipsReporter.ts"]]
      : [["list"], ["./partReporter.ts"]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
})
