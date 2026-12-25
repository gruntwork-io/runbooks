import fs from "node:fs"
import path from "node:path"
import type { ReloadLook } from "./reload.entry.ts"
import type { Reading } from "./walk.ts"

const linesOf = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : []

export const reloadReading: Reading<ReloadLook> = {
  look: async ({ page, home, loads }) => ({
    ...(await page.evaluate(async () => {
      for (const _ of [1, 2]) await new Promise(requestAnimationFrame)
      return {
        title: document.querySelector(".runbook-body h1")?.textContent ?? "none",
        notice: document.querySelector("[data-notice]")?.getAttribute("aria-label") ?? "none",
        asksForTrust: document.querySelector('[aria-label="Trust this runbook"]') !== null,
      }
    })),
    loads: String(loads()),
    ran: linesOf(path.join(home, "ran.txt")),
  }),
  rules: {
    runs: async (_world, { ran }) => (ran.length === 0 ? undefined : `ran: ${ran.join(", ")}`),
  },
}
