import { describe, expect, it } from "bun:test"
import { numberDeclared, sourceOf } from "../../e2e/declared.ts"

const SHELL = "packages/app-main/src/system/shellEnvironment.ts"

const defaultLimitOf = (reader: string): number => {
  const name = new RegExp(`function ${reader}\\(\\{[^}]*?\\btimeoutMs = ([A-Z_]+),`).exec(
    sourceOf(SHELL),
  )?.[1]
  if (name === undefined) throw new Error(`${SHELL}: ${reader} takes no default timeoutMs.`)
  return numberDeclared(SHELL, name)
}

describe("the login shell's time limits", () => {
  it("the later read of PATH waits by default longer than the capture at start, which holds up the window", () => {
    expect(defaultLimitOf("readLoginShellPath")).toBeGreaterThan(defaultLimitOf("populateShellEnv"))
  })
})
