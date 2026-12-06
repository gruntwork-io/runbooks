import { describe, expect, it } from "bun:test"
import { RANDOM_BYTES, sessionIdAt } from "./ids.ts"

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe("sessionIdAt", () => {
  it("is a version 7 UUID whose first 48 bits are the time, in milliseconds", () => {
    const id = sessionIdAt(0x0199a5c27e3b, new Uint8Array(RANDOM_BYTES))
    expect(id).toBe("0199a5c2-7e3b-7000-8000-000000000000")
    expect(id).toMatch(V7)
  })

  it("keeps the random bytes but for the version and variant bits", () => {
    const id = sessionIdAt(1, new Uint8Array(RANDOM_BYTES).fill(0xff))
    expect(id).toBe("00000000-0001-7fff-bfff-ffffffffffff")
    expect(id).toMatch(V7)
  })

  it("sorts by the time it is made at", () => {
    const random = new Uint8Array(RANDOM_BYTES).fill(0x5a)
    const ids = [Date.UTC(2026, 10, 29), Date.UTC(2027, 0, 1), 2 ** 48 - 1].map((at) =>
      sessionIdAt(at, random),
    )
    expect([...ids].sort()).toEqual(ids)
    expect(ids.at(-1)).toStartWith("ffffffff-ffff-7")
  })

  // The engine always gives it ten, so a caller meets this only through a defect in Runbooks.
  it("takes exactly ten random bytes, and says it is a bug in Runbooks when it gets other", () => {
    const refused = (bytes: number) => {
      try {
        sessionIdAt(0, new Uint8Array(bytes))
      } catch (error) {
        return error
      }
      return undefined
    }
    for (const bytes of [9, 16, 0, 11]) {
      const error = refused(bytes)
      expect(error, `${bytes} bytes`).toBeInstanceOf(Error)
      // The fault is in Runbooks, which the message says first, and which counts it names.
      expect((error as Error).message).toStartWith(
        "This is a bug in Runbooks, not in the runbook: ",
      )
      expect((error as Error).message).toContain(`10 random bytes, not ${bytes}`)
    }
    expect(refused(10)).toBeUndefined()
  })
})
