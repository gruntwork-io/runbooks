import { markedInvisible } from "@runbooks/core/protocol"

const ESC = "\u001b"
const BEL = "\u0007"
const ST = `${ESC}\\`

const isLetter = (char: string | undefined) => char !== undefined && /^[a-zA-Z]$/u.test(char)

const isAny = (char: string | undefined) =>
  char !== undefined && char !== "\n" && char !== "\r" && char !== "\u2028" && char !== "\u2029"

function sequenceEnd(text: string, at: number): number {
  const next = text[at + 1]
  if (next === "[") {
    let end = at + 2
    while (end < text.length && /^[0-9;?]$/u.test(text[end]!)) end++
    return isLetter(text[end]) ? end + 1 : -1
  }
  if (next === "]") return oscEnd(text, at)
  if (next !== undefined && "()*/+-".includes(next)) return isAny(text[at + 2]) ? at + 3 : -1
  return isLetter(next) ? at + 2 : -1
}

export function stripAnsi(text: string): string {
  if (!text.includes(ESC)) return text
  let kept = ""
  let at = 0
  while (at < text.length) {
    const esc = text.indexOf(ESC, at)
    if (esc < 0) {
      kept += text.slice(at)
      break
    }
    kept += text.slice(at, esc)
    const end = sequenceEnd(text, esc)
    if (end < 0) {
      kept += ESC
      at = esc + 1
    } else at = end
  }
  return kept
}

export function stripNonColorAnsi(text: string): string {
  if (!text.includes(ESC)) return text
  return withoutEach(withoutEach(text, charsetEnd), oscEnd)
}

function charsetEnd(text: string, at: number): number {
  const next = text[at + 1]
  if (next === undefined || !"()*/+-".includes(next)) return -1
  return isAny(text[at + 2]) ? at + 3 : at + 2
}

function oscEnd(text: string, at: number): number {
  if (text[at + 1] !== "]") return -1
  let end = at + 2
  while (end < text.length && text[end] !== BEL && text[end] !== ESC) end++
  if (text[end] === BEL) return end + 1
  return text.startsWith(ST, end) ? end + ST.length : end
}

function withoutEach(text: string, endOf: (text: string, at: number) => number): string {
  let kept = ""
  let at = 0
  for (let esc = text.indexOf(ESC); esc >= 0; esc = text.indexOf(ESC, at)) {
    const end = endOf(text, esc)
    kept += text.slice(at, end < 0 ? esc + 1 : esc)
    at = end < 0 ? esc + 1 : end
  }
  return kept + text.slice(at)
}

const BACKSPACE = "\b"

function applyBackspaces(text: string): string {
  if (!text.includes(BACKSPACE)) return text
  for (;;) {
    let kept = ""
    for (let at = 0; at < text.length; at++) {
      if (text[at] !== "\n" && text[at + 1] === BACKSPACE) at++
      else kept += text[at]
    }
    if (kept.length === text.length) return kept
    text = kept
  }
}

function applyCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text
  text = text.replace(/\r+\n/g, "\n")
  while (/\r./.test(text)) {
    text = text.replace(
      /^([^\r\n]*)\r+([^\r\n]+)/gm,
      (_, base: string, insert: string) => insert + base.slice(insert.length),
    )
  }
  return text
}

const CSI_BODY = /^[!\x3c-\x3f]*[\d;]*[\x20-\x2c]*[\x40-\x7e]/

export const hasCsi = (cleaned: string) => cleaned.includes(`${ESC}[`)

function markedOutsideCsi(text: string): string {
  let marked = ""
  let from = 0
  for (let esc = text.indexOf(ESC); esc >= 0; esc = text.indexOf(ESC, from)) {
    const end = text[esc + 1] === "[" ? sequenceEnd(text, esc) : -1
    if (end < 0) {
      marked += markedInvisible(text.slice(from, esc + 1))
      from = esc + 1
    } else {
      marked += markedInvisible(text.slice(from, esc)) + text.slice(esc, end)
      from = end
    }
  }
  return marked + markedInvisible(text.slice(from))
}

export function drawnText(text: string): string {
  const cleaned = stripNonColorAnsi(text)
  return hasCsi(cleaned)
    ? markedOutsideCsi(applyCarriageReturns(applyBackspaces(cleaned)))
    : markedInvisible(stripAnsi(cleaned))
}

export function shownText(text: string): string {
  const drawn = drawnText(text)
  if (!hasCsi(drawn)) return stripAnsi(drawn)
  const [first = "", ...chunks] = drawn.split(`${ESC}[`)
  return first + chunks.map((chunk) => chunk.replace(CSI_BODY, "")).join("")
}
