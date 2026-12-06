/**
 * jsonListOf: a JSON list cut into chunks of its own text and parsed as each
 * is asked for, which must give what JSON.parse gives of the whole, or fail
 * where it fails.
 */
import { describe, expect, it } from "bun:test"
import { jsonListOf } from "./jsonList.ts"

/** What `jsonListOf` gives of `text`: its items, or why not. */
const listed = (text: string, chunkChars?: number): unknown => {
  const list = jsonListOf(text, chunkChars)
  if (list === undefined) return "not a list"
  if (list._tag === "Invalid") return "invalid"
  try {
    return [...list.items()]
  } catch {
    return "invalid"
  }
}

/** What JSON.parse gives of `text`, as `listed` gives it. */
const parsed = (text: string): unknown => {
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) ? value : "not a list"
  } catch {
    return /^[ \t\n\r]*\[/.test(text) ? "invalid" : "not a list"
  }
}

describe("jsonListOf", () => {
  it("gives the items of a list, as JSON.parse does, whatever size its chunks are", () => {
    const text = JSON.stringify([
      { Name: "a,b]", Result: "failed" },
      [1, [2, { x: '"quoted"' }]],
      "text with , and ] and \\ in it",
      null,
      -2.5e3,
      true,
    ])
    for (const chunkChars of [1, 5, 40, 65_536])
      expect(listed(text, chunkChars)).toEqual(parsed(text))
  })

  it("cuts a list into chunks at its commas, none past the size it is given but an item", () => {
    const text = `[${Array.from({ length: 100 }, (_, i) => `{"n":${i}}`).join(",")}]`
    const list = jsonListOf(text, 100)
    expect(list?._tag).toBe("Items")
    if (list?._tag !== "Items") return
    expect([...list.items()]).toHaveLength(100)
    // Parsed a chunk at a time: a chunk that isn't JSON throws as it is reached, not before.
    const broken = jsonListOf(`[${"1,".repeat(50)}{"a":}, ${"2,".repeat(50)}3]`, 20)
    expect(broken?._tag).toBe("Items")
    if (broken?._tag !== "Items") return
    const seen: unknown[] = []
    expect(() => {
      for (const item of broken.items()) seen.push(item)
    }).toThrow()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.length).toBeLessThan(50)
  })

  it("is none for text that isn't a list, whatever it holds", () => {
    for (const text of ["", "  ", "{}", '{"a":[1]}', "1", '"["', "null", "\ufeff[1]", "x[1]"])
      expect([text, listed(text)]).toEqual([text, parsed(text)])
  })

  it("takes the whitespace JSON allows around a list, and an empty one", () => {
    for (const text of [" \t\r\n[1,\n2 ]\n\n", "[]", "[ ]", "[\n]", "[[]]", "[[],[]]"])
      expect([text, listed(text, 2)]).toEqual([text, parsed(text)])
    expect(listed("[]")).toEqual([])
  })

  it("refuses what JSON.parse refuses of a list", () => {
    for (const text of [
      "[",
      "[1",
      "[1,",
      "[1,]",
      "[,1]",
      "[,]",
      "[1 2]",
      "[1,,2]",
      "[1, ,2]",
      "[1]]",
      "[1] x",
      "[1][2]",
      "[}",
      "[{]",
      "[{]}",
      '["a]',
      '["a\\"]',
      "[1,2}",
      '[{"a":1} {"b":2}]',
      "[1\u000b]",
      "[01]",
      "[tru]",
    ])
      expect([text, listed(text, 3)]).toEqual([text, parsed(text)])
  })

  it("agrees with JSON.parse on 40,000 texts made of a list's own tokens and cut at four sizes", () => {
    const pieces = [
      "[",
      "]",
      "{",
      "}",
      ",",
      ":",
      '"a"',
      '"b,]"',
      '"\\""',
      '"\\\\"',
      "1",
      "-2.5e3",
      "true",
      "null",
      " ",
      "\n",
      '"x',
      "\\",
      "[[",
      "]]",
      ",,",
      "{}",
      "[]",
      "0",
    ]
    let seed = 12_345
    const next = () => {
      seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296
      return seed / 4_294_967_296
    }
    let lists = 0
    let valid = 0
    for (let n = 0; n < 40_000; n++) {
      // Half made of tokens, half a valid list with a character taken or put in.
      let text = ""
      if (n % 2 === 0) {
        for (let k = 1 + Math.floor(next() * 14); k > 0; k--)
          text += pieces[Math.floor(next() * pieces.length)] ?? ""
        text = `[${text}`
      } else {
        text = JSON.stringify(
          Array.from({ length: 1 + Math.floor(next() * 5) }, (_, i) => ({
            Name: `u${i}`,
            Result: "failed",
          })),
        )
        const at = Math.floor(next() * text.length)
        text =
          next() < 0.5
            ? text.slice(0, at) + text.slice(at + 1)
            : text.slice(0, at) +
              (pieces[Math.floor(next() * pieces.length)] ?? "") +
              text.slice(at)
      }
      const chunkChars = [1, 4, 11, 65_536][n % 4]
      const reference = parsed(text)
      expect([text, chunkChars, listed(text, chunkChars)]).toEqual([text, chunkChars, reference])
      if (reference !== "not a list") lists++
      if (Array.isArray(reference)) valid++
    }
    // The texts include lists of each kind, valid and not.
    expect(lists).toBeGreaterThan(30_000)
    expect(valid).toBeGreaterThan(2_000)
  })
})
