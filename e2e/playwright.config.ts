import path from "node:path"
import { defineConfig } from "@playwright/test"
import { forgetGitVariables } from "../scripts/forget-git-variables.ts"

forgetGitVariables()
process.loadEnvFile(path.join(import.meta.dirname, "..", ".env.test"))

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  grepInvert: /(?:^|\s)@packaged-only(?=\s|$)/u,
  // Under X the run stops before any launch unless the server keeps a connection it is setting up.
  globalSetup: "./x-server.ts",
  // Playwright empties it at the start of each run, so folders a killed worker left go then.
  outputDir: "test-results",
  timeout: 60_000,
  forbidOnly: !!process.env.CI,
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
})
