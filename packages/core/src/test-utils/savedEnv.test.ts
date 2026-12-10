import { afterEach, describe, expect, it } from "bun:test"
import { savedEnv } from "./savedEnv.ts"

const PRESENT = "RUNBOOKS_SAVED_ENV_PRESENT"
const ABSENT = "RUNBOOKS_SAVED_ENV_ABSENT"

afterEach(() => {
  delete process.env[PRESENT]
  delete process.env[ABSENT]
})

describe("savedEnv", () => {
  it("puts back each variable it set or cleared, the first value it found, and removes one it found absent", () => {
    process.env[PRESENT] = "original"
    const saved = savedEnv(process.env)
    saved.set(PRESENT, "first")
    saved.set(PRESENT, "second")
    saved.set(ABSENT, "set")
    expect([process.env[PRESENT], process.env[ABSENT]]).toEqual(["second", "set"])
    saved.restore()
    expect([process.env[PRESENT], Object.hasOwn(process.env, ABSENT)]).toEqual(["original", false])
  })

  it("clears a variable it is given no value for, and puts it back", () => {
    process.env[PRESENT] = "original"
    const saved = savedEnv(process.env)
    saved.set(PRESENT, undefined)
    expect(Object.hasOwn(process.env, PRESENT)).toBe(false)
    saved.restore()
    expect(process.env[PRESENT]).toBe("original")
  })
})
