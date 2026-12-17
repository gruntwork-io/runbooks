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
