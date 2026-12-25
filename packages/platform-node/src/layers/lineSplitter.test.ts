import { describe, expect, it } from "bun:test"
import { Arbitrary } from "effect"
import { between, holds, oneOf, textOf } from "@runbooks/core/test-utils/holds"
import { lineSplitter } from "./lineSplitter.ts"

function split(chunks: ReadonlyArray<string | Buffer>, maxLength?: number): string[] {
  const lines: string[] = []
  const splitter = lineSplitter((line) => lines.push(line), maxLength)
  for (const chunk of chunks) splitter.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
  splitter.end()
  return lines
}

describe("lineSplitter", () => {
  it("ends a line at \\n, \\r\\n or a lone \\r, as readline does", () => {
    expect(split(["a\nb\r\nc\rd\n\ne"])).toEqual(["a", "b", "c", "d", "", "e"])
  })

  it("holds a line until it ends, across writes", () => {
    expect(split(["ab", "c\nd", "e"])).toEqual(["abc", "de"])
  })

  it("reads a \\r\\n split across two writes as one line break", () => {
    expect(split(["a\r", "\nb"])).toEqual(["a", "b"])
  })

  it("ends a line at a \\r last in the stream", () => {
    expect(split(["a\r"])).toEqual(["a"])
  })

  it("keeps a multi-byte character split across writes whole", () => {
    const bytes = Buffer.from("é\n")
    expect(split([bytes.subarray(0, 1), bytes.subarray(1)])).toEqual(["é"])
  })

  it("gives a line longer than the limit in pieces of the limit, holding no more", () => {
    expect(split(["abcdefg", "hij\nk"], 4)).toEqual(["abcd", "efgh", "ij", "k"])
  })

  it("says each piece of a long line but its last continues", () => {
    const pieces: Array<[string, boolean]> = []
    const splitter = lineSplitter((line, continues) => pieces.push([line, continues]), 4)
    splitter.write(Buffer.from("abcdefghij\nk\n"))
    splitter.end()
    expect(pieces).toEqual([
      ["abcd", true],
      ["efgh", true],
      ["ij", false],
      ["k", false],
    ])
  })

  it("gives no empty piece after a line of exactly the limit whose \\r is held for a \\n", () => {
    expect(split(["abcd\r", "\nb"], 4)).toEqual(["abcd", "b"])
    expect(split(["abcd\r"], 4)).toEqual(["abcd"])
  })

  it("never ends a piece between the halves of a surrogate pair", () => {
    expect(split(["ab😀cd\n"], 3)).toEqual(["ab", "😀c", "d"])
  })

  it("emits nothing for an empty stream", () => {
    expect(split([])).toEqual([])
  })

  it("gives a text's lines, in the same pieces wherever its bytes are cut", () => {
    const inputs = Arbitrary.all({
      text: textOf(["a", "\n", "\r", "\r\n", "é", "😀", "bcd"], 16),
      cuts: Arbitrary.array(between(0, 40), { maxLength: 5 }),
      limit: oneOf([1_000, 2, 3, 4, 7]),
    })
    return holds(
      inputs,
      { runs: 3_000, size: 30, least: { "a line in pieces": 700, "whole lines": 1_000 } },
      ({ text, cuts, limit }) => {
        const bytes = Buffer.from(text)
        const read = (at: ReadonlyArray<number>) => {
          const pieces: Array<{ readonly piece: string; readonly continues: boolean }> = []
          const splitter = lineSplitter(
            (piece, continues) => pieces.push({ piece, continues }),
            limit,
          )
          const ends = [...at].sort((a, b) => a - b)
          for (const [n, end] of [...ends, bytes.length].entries())
            splitter.write(bytes.subarray(ends[n - 1] ?? 0, end))
          splitter.end()
          return pieces
        }
        const pieces = read(cuts)
        expect(pieces).toEqual(read([]))
        const lines = pieces
          .map(({ piece, continues }) => (continues ? piece : `${piece}\n`))
          .join("")
        expect(lines).toBe(text.replace(/\r\n?/g, "\n").replace(/[^\n]$/u, "$&\n"))
        for (const { piece, continues } of pieces) {
          expect(piece.length).toBeLessThanOrEqual(limit)
          expect(piece).not.toMatch(/\p{Surrogate}/u)
          if (continues) expect(piece).not.toBe("")
        }
        if (lines === "") return undefined
        return pieces.some(({ continues }) => continues) ? "a line in pieces" : "whole lines"
      },
    )
  })
})
