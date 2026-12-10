import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { parseSync, Visitor } from "oxc-parser"

const ROOT = path.resolve(import.meta.dirname, "../..")
const TEST = "packages/platform-node/src/integration/domain/tls/caBundle.test.ts"
const LIST = "CA_BUNDLE_ENV_VARS"

function namesOf(file: string, source: string, name: string): string[] {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const found: string[] = []
  new Visitor({
    Identifier(node) {
      if (node.name === name)
        found.push(`${file}:${source.slice(0, node.start).split("\n").length}: ${name}`)
    },
  }).visit(parsed.program)
  return [...new Set(found)]
}

describe("namesOf", () => {
  it("finds a name imported or read, and not one in a string or a comment", () => {
    const source = [
      `import { ${LIST} } from "@runbooks/core/domain/system/customCa"`,
      `const names = [...${LIST}]`,
      `const text = "${LIST}" // ${LIST}`,
    ].join("\n")
    expect(namesOf("a.ts", source, LIST)).toEqual([`a.ts:1: ${LIST}`, `a.ts:2: ${LIST}`])
  })
})

describe("the test of the programs a script runs, given the app's CA bundle", () => {
  it("names the variables the app sets literally, so a name dropped from the list it sets them from fails it", () => {
    const source = readFileSync(path.join(ROOT, TEST), "utf8")
    expect(namesOf(TEST, source, LIST)).toEqual([])
  })
})
