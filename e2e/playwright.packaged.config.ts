import path from "node:path"
import { defineConfig } from "@playwright/test"
import base from "./playwright.config.ts"

/**
 * The specs tagged @packaged, run against the app `just package-local` packages
 * for this host in out/, unsigned, rather than the build in app-out/, and
 * those tagged @packaged-only, which check what only a packaged app does. A
 * packaged app refuses the fake credential providers, the agent test port,
 * Linux's hardcoded session key and RUNBOOKS_TEST_TRASH_DIR's folder whatever
 * its environment says, and loads no start gate (fixtures.ts), so a spec
 * that needs one of those, or main's output, runs only unpackaged.
 */
export default defineConfig<{ readonly packagedApp: string | undefined }>({
  ...base,
  // @packaged-only too, which the base config leaves out. Playwright matches
  // grep against the title path and the tags, and reads an @ word in a title
  // as a tag too, so each tag is matched as a whole word.
  grep: /(?:^|\s)@packaged(?:-only)?(?=\s|$)/u,
  grepInvert: [],
  use: { ...base.use, packagedApp: packagedExecutable() },
})

/** The executable electron-builder's `--dir` writes for this host. */
function packagedExecutable(): string {
  const out = path.join(import.meta.dirname, "..", "out")
  const arm = process.arch === "arm64"
  switch (process.platform) {
    case "darwin":
      return path.join(
        out,
        arm ? "mac-arm64" : "mac",
        "Runbooks.app",
        "Contents",
        "MacOS",
        "Runbooks",
      )
    case "win32":
      return path.join(out, arm ? "win-arm64-unpacked" : "win-unpacked", "Runbooks.exe")
    default:
      return path.join(out, arm ? "linux-arm64-unpacked" : "linux-unpacked", "runbooks")
  }
}
