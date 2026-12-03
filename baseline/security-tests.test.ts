import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { PORTED_AS, SECURITY_TESTS } from "./security-tests.ts"

const ROOT = path.resolve(import.meta.dir, "..")

/** The new tree's test files, by their path from the root, with their source. */
const NEW_TESTS: ReadonlyArray<readonly [string, string]> = [
  ...new Bun.Glob("{packages,blocks}/**/*.test.{ts,tsx}").scanSync(ROOT),
].map((file) => [file, readFileSync(path.join(ROOT, file), "utf8")] as const)

/**
 * A call that runs a test or suite, starting its line and opened right before
 * the name: `it(`, `test(`, `describe(`, or a table's `it.each(rows)(`. Not
 * `.skip`, `.todo` or `.if`, which may not run it, nor a comment or a string
 * that only holds the name.
 */
const RUNS = /\n[ \t]*(?:it|test|describe)(?:\.each\([^\n]*\))?\s*\(\s*$/

/** How far before a name its call may open: past any line break between them. */
const LOOK_BACK = 200

/** Whether `source` runs a test or suite with exactly this name, in any quote style. */
const declares = (source: string, name: string) =>
  [`"${name}"`, `'${name}'`, `\`${name}\``].some((quoted) => {
    for (let at = source.indexOf(quoted); at !== -1; at = source.indexOf(quoted, at + 1)) {
      const before = at > LOOK_BACK ? source.slice(at - LOOK_BACK, at) : `\n${source.slice(0, at)}`
      if (RUNS.test(before)) return true
    }
    return false
  })

/** Whether the new tree declares the listed test `name`: under it, or under the name PORTED_AS gives, in its file. */
const ported = (name: string): boolean => {
  const port = PORTED_AS[name]
  return port === undefined
    ? NEW_TESTS.some(([, source]) => declares(source, name))
    : NEW_TESTS.some(([file, source]) => file === port.file && declares(source, port.name))
}

describe("security regression tests", () => {
  for (const { guard, tests } of SECURITY_TESTS) {
    it(`are declared in the new tree: ${guard.split(":")[0]}`, () => {
      const missing = tests.flatMap(({ file, names }) =>
        names.filter((name) => !ported(name)).map((name) => `${file}: ${name}`),
      )
      expect(missing).toEqual([])
    })
  }

  it("name each test once", () => {
    const all = SECURITY_TESTS.flatMap(({ tests }) =>
      tests.flatMap(({ file, names }) => names.map((name) => `${file}: ${name}`)),
    )
    expect(all.length).toBe(new Set(all).size)
  })

  it("count a test only where a call runs it: not skipped, a todo, or a name in a comment", () => {
    const name = "refuses a path outside the root"
    expect(declares(`it("${name}", () => {})`, name)).toBe(true)
    expect(declares(`describe(\n  '${name}',\n  () => {},\n)`, name)).toBe(true)
    expect(declares(`test(\`${name}\`, () => {})`, name)).toBe(true)
    expect(declares(`it.each(ROWS)("${name}", () => {})`, name)).toBe(true)
    for (const source of [
      `it.skip("${name}", () => {})`,
      `describe.skip("${name}", () => {})`,
      `it.todo("${name}")`,
      `it.skip.each(ROWS)("${name}", () => {})`,
      `test.if(false)("${name}", () => {})`,
      `// it("${name}")\nit("another", () => {})`,
      `const label = "${name}"`,
    ])
      expect(declares(source, name), source).toBe(false)
  })

  it("map only listed tests to another name", () => {
    const listed = new Set(
      SECURITY_TESTS.flatMap(({ tests }) => tests.flatMap(({ names }) => names)),
    )
    expect(Object.keys(PORTED_AS).filter((name) => !listed.has(name))).toEqual([])
  })
})
