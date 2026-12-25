import { describe, expect, it } from "bun:test"
import { LIMITS, markedInvisible } from "@runbooks/core/protocol"
import { holds, textOf } from "@runbooks/core/test-utils/holds"
import { shownText, stripAnsi, stripNonColorAnsi } from "./ansi.ts"

const ESC = "\u001b"
const BEL = "\u0007"
const ST = `${ESC}\\`

const REFERENCE_ANSI = new RegExp(
  String.raw`${ESC}(?:\[[0-9;?]*[a-zA-Z]|\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)|\][^${ESC}]*|[()*/+-].|[a-zA-Z])`,
  "g",
)

const referenceNonColor = (text: string) =>
  text
    .replace(new RegExp(String.raw`${ESC}[()*/+-].?`, "g"), "")
    .replace(new RegExp(String.raw`${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)?`, "g"), "")

function referenceShown(text: string): string {
  const cleaned = referenceNonColor(text)
  if (!cleaned.includes(`${ESC}[`)) return markedInvisible(cleaned.replace(REFERENCE_ANSI, ""))
  let erased = cleaned
  for (let before = ""; before !== erased;) {
    before = erased
    erased = erased.replace(new RegExp(String.raw`[^\n]${"\b"}`, "g"), "")
  }
  let returned = erased.replace(/\r+\n/g, "\n")
  while (/\r./.test(returned))
    returned = returned.replace(
      /^([^\r\n]*)\r+([^\r\n]+)/gm,
      (_, base: string, insert: string) => insert + base.slice(insert.length),
    )
  return returned
    .split(new RegExp(String.raw`${ESC}\[([0-9;?]*[a-zA-Z])`))
    .map((part, at) =>
      at % 2 === 0
        ? part.split(ESC).map(markedInvisible).join("[U+001B]")
        : part.replace(/^\?*[\d;]*[a-zA-Z]$/, ""),
    )
    .join("")
}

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

describe("stripNonColorAnsi", () => {
  it("takes out character set designations and OSC sequences, and leaves colours", () => {
    expect(stripNonColorAnsi(`${ESC}(B${ESC}]11;?${BEL}${ESC}[31merror${ESC}[0m`)).toBe(
      `${ESC}[31merror${ESC}[0m`,
    )
    expect(stripNonColorAnsi(`${ESC}]0;title${ESC}\\done`)).toBe("done")
  })

  it("takes out what a reference for character set designations and OSC sequences takes out, from random text", () => {
    const alphabet = ["a", ESC, ESC, BEL, "[", "]", "(", "+", "B", "m", "\\", "\n"]
    return holds(textOf(alphabet, 16), SHORT_TEXTS, (text) => {
      const stripped = stripNonColorAnsi(text)
      expect(stripped).toBe(referenceNonColor(text))
      return stripped === text ? undefined : "changed"
    })
  })
})

describe("shownText", () => {
  it("is a coloured line's text, after its backspaces and carriage returns", () => {
    expect(shownText(`${ESC}[32mDraft\b!${ESC}[0m Draft`)).toBe("Draf! Draft")
    expect(shownText(`50%\r${ESC}[32m100%${ESC}[0m done\r\n`)).toBe("100% done\n")
  })

  it("is a plain line as it is, its backspaces marked, without escape sequences", () => {
    expect(shownText("Draft\b!")).toBe("Draft[U+0008]!")
    expect(shownText(`ok${ESC}M next`)).toBe("ok next")
  })

  it("marks the escape of a sequence that never ends", () => {
    expect(shownText(`ok${ESC}[`)).toBe("ok[U+001B][")
    expect(shownText(`${ESC}[32mok${ESC}[3;`)).toBe("ok[U+001B][3;")
  })

  it("is what a reference shows, each character a reader doesn't see in it written as its code point, from random text made of the characters lines are made of", () => {
    const alphabet = ["a", " ", ESC, ESC, BEL, ..."[](Bm3;?".split(""), "\b", "\r", "\n"]
    return holds(textOf(alphabet, 16), SHORT_TEXTS, (text) => {
      const shown = shownText(text)
      expect(shown).toBe(referenceShown(text))
      return shown === text ? undefined : "changed"
    })
  })
})
