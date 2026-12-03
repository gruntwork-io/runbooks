import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { PORTED_AS, SECURITY_TESTS } from "./security-tests.ts"

const ROOT = path.resolve(import.meta.dir, "..")

/** The new tree's test files, by their path from the root, with their source. */
const NEW_TESTS: ReadonlyArray<readonly [string, string]> = [
  ...new Bun.Glob("{packages,blocks}/**/*.test.{ts,tsx}").scanSync(ROOT),
].map((file) => [file, readFileSync(path.join(ROOT, file), "utf8")] as const)

/** Whether `source` declares a test or suite with exactly this name, in any quote style. */
const declares = (source: string, name: string) =>
  [`"${name}"`, `'${name}'`, `\`${name}\``].some((quoted) => source.includes(quoted))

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

  it("map only listed tests to another name", () => {
    const listed = new Set(
      SECURITY_TESTS.flatMap(({ tests }) => tests.flatMap(({ names }) => names)),
    )
    expect(Object.keys(PORTED_AS).filter((name) => !listed.has(name))).toEqual([])
  })
})
