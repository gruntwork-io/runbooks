import path from "node:path"
import { defineConfig } from "@playwright/test"
import base from "./playwright.config.ts"

export default defineConfig<{ readonly packagedApp: string | undefined }>({
  ...base,
  grep: /(?:^|\s)@packaged(?:-only)?(?=\s|$)/u,
  grepInvert: [],
  use: { ...base.use, packagedApp: packagedExecutable() },
})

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
