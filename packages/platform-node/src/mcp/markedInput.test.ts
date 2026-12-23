import { describe, expect, it } from "bun:test"
import { refusedMarks } from "./markedInput.ts"

const SECRET = "s3cr3t-next-to-a-mark"

describe("refusedMarks", () => {
  it("finds a mark in a string at its path, in an object, a list, and a key, and nowhere else", () => {
    const args = {
      session: "00000000-0000-7000-8000-000000000001",
      values: { city: "Caf[U+00AD]e", "na[U+200D]me": "x", fine: "Caf\u00ADe" },
      parts: {
        city: [
          { key: "a", value: "ok" },
          { key: "b", value: "[U+202E]" },
        ],
      },
    }
    expect(refusedMarks(args).map(({ path }) => path)).toEqual([
      ["values"],
      ["values", "city"],
      ["parts", "city", "1", "value"],
    ])
    expect(refusedMarks({ values: { a: "x\u202Ey", list: ["\u200B"] } })).toEqual([])
    expect(refusedMarks(undefined)).toEqual([])
    expect(refusedMarks({})).toEqual([])
  })

  it("says what to send for one mark, a counted one and several, and quotes no text but the marks", () => {
    const [one, counted, several, many] = refusedMarks({
      one: `${SECRET}[U+00AD]`,
      counted: `[U+200B ×3]${SECRET}`,
      several: `[U+00AD] ${SECRET} [U+200C] [U+00AD]`,
      many: "[U+0001][U+0002][U+0003][U+0004]",
    })
    expect(one?.message).toBe(
      "Holds the mark [U+00AD], which stands for a character you can't see: send U+00AD itself, not the text [U+00AD].",
    )
    expect(counted?.message).toBe(
      "Holds the mark [U+200B ×3], which stands for a character you can't see: send U+200B itself, 3 times, not the text [U+200B ×3].",
    )
    expect(several?.message).toBe(
      "Holds the marks [U+00AD], [U+200C], which stand for characters you can't see: send each character itself (U+00AD, U+200C), not the text of its mark.",
    )
    expect(many?.message).toContain("[U+0001], [U+0002], [U+0003] and others")
    expect(many?.message).not.toContain("[U+0004]")
    for (const refusal of [one, counted, several]) expect(refusal?.message).not.toContain(SECRET)
  })

  it("reads arguments nested thousands deep, as the SDK admits them, without recursion", () => {
    let nested: unknown = "[U+202E]"
    for (let depth = 0; depth < 9_000; depth++) nested = [nested]
    const [refused, ...rest] = refusedMarks({ values: nested })
    expect(rest).toEqual([])
    expect(refused?.path.length).toBe(9_001)
  })
})
