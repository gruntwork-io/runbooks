/**
 * A runbook's document lists its first `MAX_ERRORS` configuration errors
 * and counts the rest, so a runbook of tens of thousands of problems costs
 * what a hundred do. `FoundErrors` builds each `ConfigError` that is
 * listed, from the problem it held until then. One made anywhere else is
 * made for every problem, listed or not, which no build, lint or test of
 * the cap sees: only the one error for a runbook file over the size the
 * loader reads (`tooLarge`) is built by hand, as it is the only one.
 */
import { expect, it } from "bun:test"
import path from "node:path"
import { trackedText } from "./tracked-text.ts"

const REPO = path.resolve(import.meta.dirname, "../..")

const BUILDERS = ["packages/core/src/document/foundErrors.ts", "packages/core/src/document/load.ts"]

it("builds a ConfigError only in foundErrors.ts, and in load.ts for a runbook file too large", () => {
  const built = trackedText(REPO)
    .filter(([file]) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter(([, text]) => text.includes("new ConfigError("))
    .map(([file]) => file)
  expect(built.sort()).toEqual(BUILDERS)
})
