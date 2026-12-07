import { describe, expect, it } from "bun:test"
import { markedInvisible } from "@runbooks/core/protocol"
import { shownText, stripAnsi, stripNonColorAnsi } from "./ansi.ts"

// The escape sequences in a run's log. Today's tests (web/src/lib/logs.test.ts)
// are their specification, and today's ANSI_REGEX, as main's draft #1748
// fixes it, the oracle the scanner must agree with.

const ESC = "\u001b"
const BEL = "\u0007"
/** OSC's other end: ESC \. */
const ST = `${ESC}\\`

/**
 * ANSI_REGEX as main's draft #1748 has it (web/src/lib/logs.ts at a7dd3230,
 * from `gh pr diff 1748 -R gruntwork-io/runbooks`), built around its control
 * characters: an OSC ends at its first BEL or ST. A test's reference only;
 * the app strips with ansi.ts. #1748 is a draft, in no release: if its
 * regex changes before it merges, this copy and the parity target move.
 */
const PR_1748 = new RegExp(
  String.raw`${ESC}(?:\[[0-9;?]*[a-zA-Z]|\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)|\][^${ESC}]*|[()*/+-].|[a-zA-Z])`,
  "g",
)

/** Today's stripNonColorAnsi, from its CHARSET_REGEX and OSC_REGEX. */
const todayNonColor = (text: string) =>
  text
    .replace(new RegExp(String.raw`${ESC}[()*/+-].?`, "g"), "")
    .replace(new RegExp(String.raw`${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)?`, "g"), "")

/**
 * Today's shownText, from its regexes (ANSI_REGEX as #1748 has it), but for
 * one change: a line without colour shows without its escape sequences, as
 * today's LinkifiedText draws it, where today's search matched them.
 */
function todayShown(text: string): string {
  const cleaned = todayNonColor(text)
  if (!cleaned.includes(`${ESC}[`)) return cleaned.replace(PR_1748, "")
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
  const [first = "", ...chunks] = returned.split(`${ESC}[`)
  return (
    first +
    chunks.map((chunk) => chunk.replace(/^[!\x3c-\x3f]*[\d;]*[\x20-\x2c]*[\x40-\x7e]/, "")).join("")
  )
}

/** `count` strings of up to `length` characters from `alphabet`, the same each run. */
function strings(alphabet: ReadonlyArray<string>, count: number, length: number): string[] {
  let seed = 7
  const next = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed
  }
  return Array.from({ length: count }, () =>
    Array.from({ length: next() % length }, () => alphabet[next() % alphabet.length]).join(""),
  )
}

describe("stripAnsi", () => {
  it("takes out colour codes and other escape sequences", () => {
    expect(stripAnsi("\x1b[32mgreen text\x1b[0m")).toBe("green text")
    expect(stripAnsi("\x1b[31mred\x1b[0m and \x1b[34mblue\x1b[0m")).toBe("red and blue")
    expect(stripAnsi("\x1b[1mbold\x1b[0m")).toBe("bold")
    expect(stripAnsi("\x1b[38;5;196mextended color\x1b[0m")).toBe("extended color")
    expect(stripAnsi("\x1b]0;title\x07done")).toBe("done")
    expect(stripAnsi("\x1b(Breset")).toBe("reset")
  })

  // main's draft #1748's cases.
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
    // A log line holds up to 16,384 units (protocol.ts); this one is longer.
    const uri = `https://example.com/${"a".repeat(100_000)}`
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

describe("stripAnsi, against #1748's regex", () => {
  const agrees = (text: string) =>
    expect([text, stripAnsi(text)]).toEqual([text, text.replace(PR_1748, "")])

  it("reads an OSC up to its first BEL or ST, else up to the next ESC", () => {
    // A link (OSC 8) ended by STs keeps its text, as the log view shows it.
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

  it("takes out what #1748's takes out, from text made of the characters sequences are made of", () => {
    const alphabet = [ESC, ESC, BEL, "[", "]", "(", "B", "m", "3", ";", "\\", "\n", "a"]
    for (const text of strings(alphabet, 20_000, 16)) agrees(text)
  })
})

/** A source of 32-bit numbers, the same for a seed (mulberry32). */
function numbers(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return (mixed ^ (mixed >>> 14)) >>> 0
  }
}

/** Each character from `from` to `to`, as a string of one UTF-16 unit. */
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) => String.fromCharCode(from + n))

/**
 * What the generated text is made of: ESC, BEL and ST alone; CSI and OSC
 * sequences whole, cut short and unended; character sets; invisible
 * characters (zero width, bidi controls); C0 and C1 controls; the line
 * terminators a regex's `.` does not match; lone surrogates; and text.
 */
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

/** The seed of the generated text: a failure names it, and the same seed makes the same text. */
const SEED = 1748

describe("stripAnsi, against #1748's regex, on generated text", () => {
  /** Text of `size` UTF-16 units or more, of pieces drawn by `next`. */
  const textOf = (next: () => number, size: number) => {
    let text = ""
    while (text.length < size) text += PIECES[next() % PIECES.length] ?? ""
    return text
  }

  it(`agrees on 200,000 short texts, 128 of 10 to 40 KB and one of 1 MB, from seed ${SEED}`, () => {
    const next = numbers(SEED)
    const texts = [
      ...Array.from({ length: 200_000 }, () => textOf(next, next() % 64)),
      ...Array.from({ length: 128 }, () => textOf(next, 10_240 + (next() % 30_720))),
      textOf(next, 1_048_576),
    ]
    expect(texts.filter((text) => text.length > 10_240)).toHaveLength(129)
    expect(texts.at(-1)?.length).toBeGreaterThanOrEqual(1_048_576)
    const differ = texts.flatMap((text, n) =>
      stripAnsi(text) === text.replace(PR_1748, "")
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

  it("takes out what today's takes out", () => {
    const alphabet = [ESC, ESC, BEL, "[", "]", "(", "+", "B", "m", "\\", "\n", "a"]
    for (const text of strings(alphabet, 20_000, 16))
      expect([text, stripNonColorAnsi(text)]).toEqual([text, todayNonColor(text)])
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

  it("is what today's shows, each character a reader doesn't see in it written as its code point, from text made of the characters lines are made of", () => {
    const alphabet = [
      ESC,
      ESC,
      BEL,
      "[",
      "]",
      "(",
      "B",
      "m",
      "3",
      ";",
      "?",
      "\b",
      "\r",
      "\n",
      "a",
      " ",
    ]
    for (const text of strings(alphabet, 20_000, 16))
      expect([text, shownText(text)]).toEqual([text, markedInvisible(todayShown(text))])
  })
})
