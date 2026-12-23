import { readFileSync } from "node:fs"
import path from "node:path"
import { Glob } from "bun"
import { describe, expect, it } from "bun:test"
import * as registry from "@runbooks/blocks"
import { appVersion } from "@runbooks/cli/appVersion"
import { parseRunbook } from "@runbooks/core/document/parse"

const ROOT = path.resolve(import.meta.dir, "../..")

const FIXTURES = ["testdata/**/*.mdx", "blocks/*/testdata/**/*.mdx"].flatMap((pattern) => [
  ...new Glob(pattern).scanSync(ROOT),
])

describe("the fixtures", () => {
  it("hold no task whose own form has no id, so each parses as before such a task was refused", () => {
    const version = appVersion()
    const without = FIXTURES.flatMap((file) => {
      const runbook = path.join(ROOT, file)
      const parsed = parseRunbook(readFileSync(runbook, "utf8"), registry, {
        file: runbook,
        appVersion: version,
      })
      if (parsed._tag === "Invalid") return []
      return parsed.document.blocks.flatMap((block) =>
        "nestedIn" in block && block.nestedIn !== undefined && block.id === undefined ? [file] : [],
      )
    })
    expect(FIXTURES.length).toBeGreaterThan(100)
    expect(without).toEqual([])
  })
})
