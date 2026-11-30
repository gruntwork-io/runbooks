import { describe, expect, it } from "bun:test"
import { shownText, stripAnsi, stripNonColorAnsi } from "./ansi.ts"

// The escape sequences in a run's log. Today's tests (web/src/lib/logs.test.ts)
// are their specification, and today's ANSI_REGEX the oracle the scanner
// must agree with.

const ESC = "\u001b"
const BEL = "\u0007"

/** Today's ANSI_REGEX (web/src/lib/logs.ts), built around its control characters. */
const TODAY = new RegExp(
  String.raw`${ESC}(?:\[[0-9;?]*[a-zA-Z]|\][^${BEL}]*(?:${BEL}|${ESC}\\)|\][^${ESC}]*|[()*/+-].|[a-zA-Z])`,
  "g",
)

/** Today's stripNonColorAnsi, from its CHARSET_REGEX and OSC_REGEX. */
const todayNonColor = (text: string) =>
  text
    .replace(new RegExp(String.raw`${ESC}[()*/+-].?`, "g"), "")
    .replace(new RegExp(String.raw`${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)?`, "g"), "")

/**
 * Today's shownText, from its regexes, but for one change: a line without
 * colour shows without its escape sequences, as today's LinkifiedText draws
 * it, where today's search matched them.
 */
function todayShown(text: string): string {
  const cleaned = todayNonColor(text)
  if (!cleaned.includes(`${ESC}[`)) return cleaned.replace(TODAY, "")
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

  it("leaves other text as it is, emoji and all", () => {
    expect(stripAnsi("plain text")).toBe("plain text")
    expect(stripAnsi("")).toBe("")
    expect(stripAnsi("\x1b[32m✅ success\x1b[0m")).toBe("✅ success")
  })
})

describe("stripAnsi, against today's regex", () => {
  const agrees = (text: string) =>
    expect([text, stripAnsi(text)]).toEqual([text, text.replace(TODAY, "")])

  it("reads an OSC up to its BEL, else its last ST, else the next ESC", () => {
    // A link (OSC 8), ended by STs: up to the last one, the link's text and all.
    agrees(`${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\ done`)
    agrees(`${ESC}]0;title${BEL}after${ESC}\\`)
    agrees(`${ESC}]0;title${ESC}[31mred`)
    agrees(`${ESC}]0;never ended`)
  })

  it("keeps an ESC that starts no sequence", () => {
    agrees(`${ESC}[31;`)
    agrees(`${ESC}(\n`)
    agrees(`${ESC}`)
    agrees(`${ESC}1`)
  })

  it("takes out what today's takes out, from text made of the characters sequences are made of", () => {
    const alphabet = [ESC, ESC, BEL, "[", "]", "(", "B", "m", "3", ";", "\\", "\n", "a"]
    for (const text of strings(alphabet, 20_000, 16)) agrees(text)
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

  it("is a plain line as it is, its backspaces too, without escape sequences", () => {
    expect(shownText("Draft\b!")).toBe("Draft\b!")
    expect(shownText(`ok${ESC}M next`)).toBe("ok next")
  })

  it("is what today's shows, from text made of the characters lines are made of", () => {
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
      expect([text, shownText(text)]).toEqual([text, todayShown(text)])
  })
})
