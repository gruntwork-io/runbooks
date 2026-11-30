import { describe, expect, it } from "bun:test"
import { stripAnsi } from "./ansi.ts"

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
    // A fixed seed: the same strings each run.
    let seed = 7
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed
    }
    for (let n = 0; n < 20_000; n++)
      agrees(Array.from({ length: next() % 16 }, () => alphabet[next() % alphabet.length]).join(""))
  })
})
