import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { outdated } from "./plugin-types.ts"

const GENERATED = path.resolve(import.meta.dir, "../packages/core/src/plugin/generated")

describe("plugin protocol types", () => {
  it("are generated from the current JSON Schema files", () => {
    expect(outdated()).toEqual([])
  })

  it("mark each export @__PURE__, so a bundle keeps only the schemas it uses", () => {
    const files = readdirSync(GENERATED).filter((name) => name.endsWith(".ts"))
    expect(files.length).toBeGreaterThan(0)
    const unmarked = files.flatMap((name) =>
      readFileSync(path.join(GENERATED, name), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("export const ") && !line.includes("/* @__PURE__ */"))
        .map((line) => `${name}: ${line}`),
    )
    expect(unmarked).toEqual([])
  })
})
