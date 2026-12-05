import { describe, expect, it } from "bun:test"
import { MAX_CANDIDATES, nearest } from "./nearest.ts"

describe("nearest", () => {
  it("suggests the name a few edits away, or in another case, of up to 60 characters", () => {
    expect(nearest("Regoin", ["Zone", "Region"])).toBe("Region")
    expect(nearest("REGION", ["Region"])).toBe("Region")
    const sixty = "x".repeat(59)
    expect(nearest(`${sixty}a`, [`${sixty}b`])).toBe(`${sixty}b`)
    expect(nearest(sixty.toUpperCase() + "A", [`${sixty}a`])).toBe(`${sixty}a`)
  })

  // Comparing two names costs the product of their lengths, and a message
  // quotes at most 60 characters of either.
  it("suggests no name over 60 characters, and nothing for a name that long", () => {
    const sixty = "x".repeat(60)
    expect(nearest(`${sixty}a`, [`${sixty}b`])).toBeUndefined()
    expect(nearest(sixty, [`${sixty}a`])).toBeUndefined()
    expect(nearest(`${sixty}A`, [`${sixty}a`])).toBeUndefined()
  })

  // Each candidate costs up to 60 x 60 steps, and a form of a MiB holds
  // 12,000 fields: 100 unknown reads of them took 23 s of CPU.
  it("reads a bounded part of 12,000 candidates, and suggests none of them", () => {
    let read = 0
    function* fields() {
      for (let at = 0; at < 12_000; at++) {
        read += 1
        yield at === 11_999 ? "region" : `field_${at}`
      }
    }
    expect(nearest("regoin", fields())).toBeUndefined()
    // The one past the bound shows there are too many.
    expect(read).toBeLessThanOrEqual(MAX_CANDIDATES + 1)
  })

  it("suggests from MAX_CANDIDATES candidates, and from none when there is one more", () => {
    const fields = Array.from({ length: MAX_CANDIDATES }, (_, at) => `field_${at}`)
    expect(nearest("fieldd_7", fields)).toBe("field_7")
    expect(nearest("fieldd_7", [...fields, "field_x"])).toBeUndefined()
  })

  it("suggests the nearest of 200 candidates, as a form of that many fields has", () => {
    const fields = Array.from({ length: 200 }, (_, at) => `field_${at}`)
    expect(nearest("regoin", [...fields, "region"])).toBe("region")
    expect(nearest("fieldd_7", fields)).toBe("field_7")
  })
})
