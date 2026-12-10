import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { CA_BUNDLE_ENV_VARS } from "@runbooks/core/domain/system/customCa"
import { type Expression, type Node, parseSync, Visitor } from "oxc-parser"

const ROOT = path.resolve(import.meta.dirname, "../..")
const TEST = "packages/platform-node/src/integration/domain/tls/caBundle.test.ts"
const NOT_WRITTEN = "..."

const unwrap = (node: Expression): Expression =>
  node.type === "ParenthesizedExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression"
    ? unwrap(node.expression)
    : node

const calledName = (node: Node): string | undefined => {
  if (node.type !== "CallExpression") return undefined
  const callee = unwrap(node.callee)
  if (callee.type === "Identifier") return callee.name
  return callee.type === "MemberExpression" && !callee.computed ? callee.property.name : undefined
}

function assertedNames(file: string, source: string): string[][] {
  const parsed = parseSync(file, source)
  const first = parsed.errors[0]
  if (first) throw new Error(`${file} does not parse: ${first.message}`)
  const found: string[][] = []
  new Visitor({
    CallExpression(node) {
      const callee = unwrap(node.callee)
      if (
        callee.type !== "MemberExpression" ||
        callee.computed ||
        !["toEqual", "toStrictEqual"].includes(callee.property.name)
      )
        return
      const asserted = unwrap(callee.object)
      const [given] = asserted.type === "CallExpression" ? asserted.arguments : []
      if (
        asserted.type !== "CallExpression" ||
        calledName(asserted) !== "expect" ||
        given === undefined ||
        given.type === "SpreadElement" ||
        calledName(unwrap(given)) !== "caBundleEnv"
      )
        return
      const [expected] = node.arguments
      const object =
        expected === undefined || expected.type === "SpreadElement" ? undefined : unwrap(expected)
      found.push(
        object?.type !== "ObjectExpression"
          ? [NOT_WRITTEN]
          : object.properties
              .map((property) =>
                property.type !== "Property" || property.computed
                  ? NOT_WRITTEN
                  : property.key.type === "Identifier"
                    ? property.key.name
                    : String((property.key as { value?: unknown }).value),
              )
              .sort(),
      )
    },
  }).visit(parsed.program)
  return found
}

describe("assertedNames", () => {
  const WRITTEN = `expect(caBundleEnv(bundle, {})).toEqual({ A_VAR: bundle, "B_VAR": bundle, C_VAR })`

  it("finds the names the expected object writes out, whether the call is a name or a member", () => {
    expect(assertedNames("a.ts", WRITTEN)).toEqual([["A_VAR", "B_VAR", "C_VAR"]])
    expect(assertedNames("a.ts", WRITTEN.replace("caBundleEnv", "ca.caBundleEnv"))).toEqual([
      ["A_VAR", "B_VAR", "C_VAR"],
    ])
    expect(assertedNames("a.ts", WRITTEN.replace("toEqual", "toStrictEqual"))).toEqual([
      ["A_VAR", "B_VAR", "C_VAR"],
    ])
  })

  it("shows what is not written out, and finds no assertion where there is none", () => {
    const derived = [
      `expect(caBundleEnv(bundle, {})).toEqual(Object.fromEntries(CA_BUNDLE_ENV_VARS.map((n) => [n, bundle])))`,
      `expect(caBundleEnv(bundle, {})).toEqual({ ...expected, A_VAR: bundle })`,
      `expect(caBundleEnv(bundle, {})).toEqual({ [name]: bundle, A_VAR: bundle })`,
    ]
    for (const source of derived) expect(assertedNames("a.ts", source).flat()).toContain("...")
    const none = [
      `expect(Object.keys(caBundleEnv(bundle, {}))).toEqual(names)`,
      `for (const name of Object.keys(caBundleEnv(bundle, {}))) expect(name).toBeString()`,
      `expect(caBundleEnv(undefined, {})).toBe(env)\nexpect(other(bundle)).toEqual({ A_VAR: bundle })`,
    ]
    for (const source of none) expect(assertedNames("a.ts", source)).toEqual([])
  })
})

describe("the test of the programs a script runs, given the app's CA bundle", () => {
  it("names the variables the app sets literally, so a name dropped from the list it sets them from fails it", () => {
    const source = readFileSync(path.join(ROOT, TEST), "utf8")
    expect(assertedNames(TEST, source)).toEqual([[...CA_BUNDLE_ENV_VARS].sort()])
  })
})
