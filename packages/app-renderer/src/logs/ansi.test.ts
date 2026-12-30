import { describe, expect, it } from "bun:test"
import { markedInvisible } from "@runbooks/core/protocol"
import { holds, textOf } from "@runbooks/core/test-utils/holds"
import { drawnText, shownText, stripNonColorAnsi } from "./ansi.ts"

const ESC = "\u001b"
const BEL = "\u0007"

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

  it("draws a code with semicolons, and leaves a code with a colon out of what is drawn and searched", () => {
    const semicolons = `${ESC}[38;2;1;2;3mred${ESC}[0m`
    const colons = `${ESC}[38:2::1:2:3mred${ESC}[0m`
    expect(drawnText(semicolons)).toBe(semicolons)
    expect(shownText(semicolons)).toBe("red")
    expect(drawnText(colons)).toBe(`red${ESC}[0m`)
    expect(shownText(colons)).toBe("red")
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
