import { describe, expect, it } from "bun:test"
import { LIMITS } from "../limits.ts"
import { holds, textOf } from "../test-utils/holds.ts"
import { stripAnsi } from "./ansi.ts"

const ESC = "\u001b"
const BEL = "\u0007"
const ST = `${ESC}\\`

const REFERENCE_ANSI = new RegExp(
  String.raw`${ESC}(?:\[[0-9;:?]*[a-zA-Z]|\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)|\][^${ESC}]*|[()*/+-].|[a-zA-Z])`,
  "g",
)

const SHORT_TEXTS = { runs: 10_000, size: 20, least: { changed: 1_200 } }

describe("stripAnsi", () => {
  it("takes out colour codes and other escape sequences", () => {
    expect(stripAnsi("\x1b[32mgreen text\x1b[0m")).toBe("green text")
    expect(stripAnsi("\x1b[31mred\x1b[0m and \x1b[34mblue\x1b[0m")).toBe("red and blue")
    expect(stripAnsi("\x1b[1mbold\x1b[0m")).toBe("bold")
    expect(stripAnsi("\x1b[38;5;196mextended color\x1b[0m")).toBe("extended color")
    expect(stripAnsi("\x1b]0;title\x07done")).toBe("done")
    expect(stripAnsi("\x1b(Breset")).toBe("reset")
  })

  it("takes out a colour code written with colons, and keeps one that is cut short", () => {
    expect(stripAnsi("\x1b[38:2::1:2:3mred\x1b[4:3m and\x1b[0m")).toBe("red and")
    expect(stripAnsi("a \x1b[38:2::1:")).toBe("a \x1b[38:2::1:")
  })

  it("keeps the text of a link (OSC 8) ended by BEL or ST", () => {
    expect(stripAnsi("see \x1b]8;;http://a\x07docs\x1b]8;;\x07 end")).toBe("see docs end")
    expect(stripAnsi("see \x1b]8;;http://a\x1b\\docs\x1b]8;;\x1b\\ end")).toBe("see docs end")
    expect(
      stripAnsi(
        "see \x1b]8;;http://a\x1b\\docs\x1b]8;;\x1b\\ and \x1b]8;;http://b\x1b\\more\x1b]8;;\x1b\\ end",
      ),
    ).toBe("see docs and more end")
  })

  it("keeps the text of a link whose URI runs as long as a log line may", () => {
    const uri = `https://example.com/${"a".repeat(100_000)}`
    expect(uri.length).toBeGreaterThan(LIMITS.maxLogLineLength)
    const params = "0;".repeat(10_000)
    expect(stripAnsi(`see \x1b]8;;${uri}\x1b\\docs\x1b]8;;\x1b\\ end`)).toBe("see docs end")
    expect(stripAnsi(`see \x1b]8;;${uri}\x07docs\x1b]8;;\x07 end`)).toBe("see docs end")
    expect(stripAnsi(`a \x1b[${params}31mred\x1b[0m b`)).toBe("a red b")
  })

  it("leaves other text as it is, emoji and all", () => {
    expect(stripAnsi("plain text")).toBe("plain text")
    expect(stripAnsi("")).toBe("")
    expect(stripAnsi("\x1b[32m✅ success\x1b[0m")).toBe("✅ success")
  })
})

describe("stripAnsi, against a reference regex", () => {
  const agrees = (text: string) =>
    expect([text, stripAnsi(text)]).toEqual([text, text.replace(REFERENCE_ANSI, "")])

  it("reads an OSC up to its first BEL or ST, else up to the next ESC", () => {
    const link = `${ESC}]8;;https://example.com${ST}link${ESC}]8;;${ST} done`
    agrees(link)
    expect(stripAnsi(link)).toBe("link done")
    agrees(`${ESC}]0;title${BEL}after${ST}`)
    agrees(`${ESC}]0;title${ESC}[31mred`)
    agrees(`${ESC}]0;never ended`)
  })

  it("keeps an ESC that starts no sequence", () => {
    agrees(`${ESC}[31;`)
    agrees(`${ESC}(\n`)
    agrees(`${ESC}`)
    agrees(`${ESC}1`)
  })

  it("takes out what the reference regex takes out, from text made of the characters sequences are made of", () => {
    const alphabet = ["a", ESC, ESC, BEL, "[", "]", "(", "B", "m", "3", ";", "\\", "\n"]
    return holds(textOf(alphabet, 16), SHORT_TEXTS, (text) => {
      agrees(text)
      return stripAnsi(text) === text ? undefined : "changed"
    })
  })
})

function numbers(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return (mixed ^ (mixed >>> 14)) >>> 0
  }
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) => String.fromCharCode(from + n))

const PIECES: ReadonlyArray<string> = [
  ESC,
  BEL,
  ST,
  `${ESC}[`,
  `${ESC}]`,
  `${ESC}(`,
  "\\",
  "[",
  "]",
  `${ESC}[31m`,
  `${ESC}[0m`,
  `${ESC}[38;5;196m`,
  `${ESC}[?25l`,
  `${ESC}[12;`,
  `${ESC}[3`,
  `${ESC}]8;;https://example.com${ST}`,
  `${ESC}]8;;${ST}`,
  `${ESC}]8;;http://a${BEL}`,
  `${ESC}]8;;${BEL}`,
  `${ESC}]0;title${ST}`,
  `${ESC}]0;title${BEL}`,
  `${ESC}]11;?${BEL}`,
  `${ESC}]8;;https://never-ended`,
  `${ESC}]0;`,
  `${ESC}(B`,
  `${ESC})0`,
  `${ESC}*`,
  `${ESC}M`,
  `${ESC}c`,
  `${ESC}7`,
  ...range(0x200b, 0x200d),
  "\ufeff",
  ...range(0x202a, 0x202e),
  ...range(0x2066, 0x2069),
  ...range(0x00, 0x1f),
  ...range(0x7f, 0x9f),
  "\u2028",
  "\u2029",
  "\ud800",
  "\udbff",
  "\udc00",
  "\udfff",
  "\u{1f600}",
  "a",
  "link",
  " ",
  "\u00e9",
  "\u6f22",
]

const SEED = 7919

describe("stripAnsi, against a reference regex, on generated text", () => {
  const written = (next: () => number, size: number) => {
    let text = ""
    while (text.length < size) text += PIECES[next() % PIECES.length] ?? ""
    return text
  }

  it(`agrees on 200,000 short texts, 128 of 10 to 40 KB and one of 1 MB, from seed ${SEED}`, () => {
    const next = numbers(SEED)
    const texts = [
      ...Array.from({ length: 200_000 }, () => written(next, next() % 64)),
      ...Array.from({ length: 128 }, () => written(next, 10_240 + (next() % 30_720))),
      written(next, 1_048_576),
    ]
    expect(texts.filter((text) => text.length > 10_240)).toHaveLength(129)
    expect(texts.at(-1)?.length).toBeGreaterThanOrEqual(1_048_576)
    const differ = texts.flatMap((text, n) =>
      stripAnsi(text) === text.replace(REFERENCE_ANSI, "")
        ? []
        : [text.length <= 200 ? JSON.stringify(text) : `text ${n}, ${text.length} units`],
    )
    expect(differ).toEqual([])
  })
})
