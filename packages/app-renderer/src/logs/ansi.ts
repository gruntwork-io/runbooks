/**
 * The terminal escape sequences in a run's log, as today's log view reads
 * them (web/src/lib/logs.ts, with main's draft #1748: an OSC ends at its
 * first BEL or ST). Found by character, not by regex: a regex
 * that matches the escape character trips no-control-regex
 * (packages/core/src/domain/gitAuth/live.ts reads control characters the
 * same way).
 */

import { markedInvisible } from "@runbooks/core/protocol"

const ESC = "\u001b"
const BEL = "\u0007"
/** OSC's other end: ESC \. */
const ST = `${ESC}\\`

const isLetter = (char: string | undefined) => char !== undefined && /^[a-zA-Z]$/u.test(char)

/** What a regex's `.` matches: any character but a line terminator. */
const isAny = (char: string | undefined) =>
  char !== undefined && char !== "\n" && char !== "\r" && char !== "\u2028" && char !== "\u2029"

/**
 * The end of the sequence that starts with the ESC at `at`, or -1 when none
 * does, as ANSI_REGEX matches one with main's draft #1748:
 *
 * - CSI: ESC [, parameters (digits, `;`, `?`), a letter. Colours, cursor moves.
 * - OSC: ESC ], up to its first BEL or ST; else up to the next ESC, or the
 *   end (`oscEnd`). Titles, links: a link's text, between two, stays.
 * - A character set designation, ESC ( B as tput sgr0 writes it, and the
 *   like: ESC, one of `()*` `/+-`, one more character.
 * - ESC and a letter.
 */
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

/** `text` without its ANSI escape sequences: what a download saves of a line. */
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
    // Not a sequence: the ESC stays, as today's.
    if (end < 0) {
      kept += ESC
      at = esc + 1
    } else at = end
  }
  return kept
}

/**
 * `text` without what ansi-to-react can't draw, as today's
 * stripNonColorAnsi: character set designations (ESC ( B, from tput sgr0),
 * then OSC sequences (ESC ] ... BEL or ST, such as gh's background colour
 * queries), the ST optional.
 */
export function stripNonColorAnsi(text: string): string {
  if (!text.includes(ESC)) return text
  return withoutEach(withoutEach(text, charsetEnd), oscEnd)
}

/** The end of ESC, one of `()*` `/+-`, and the character after it if any, at `at`; else -1. */
function charsetEnd(text: string, at: number): number {
  const next = text[at + 1]
  if (next === undefined || !"()*/+-".includes(next)) return -1
  return isAny(text[at + 2]) ? at + 3 : at + 2
}

/** The end of ESC ], up to a BEL or ESC, and that BEL or ST, at `at`; else -1. */
function oscEnd(text: string, at: number): number {
  if (text[at + 1] !== "]") return -1
  let end = at + 2
  while (end < text.length && text[end] !== BEL && text[end] !== ESC) end++
  if (text[end] === BEL) return end + 1
  return text.startsWith(ST, end) ? end + ST.length : end
}

/** `text` without each sequence `endOf` finds at an ESC, in one pass. */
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

/** Each backspace erases the character before it, but a line break, as ansi-to-react applies them. */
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

/**
 * Text after a carriage return overwrites the start of its line, as
 * escape-carriage applies it for ansi-to-react.
 */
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

/** What anser takes as a CSI sequence's body, after the ESC [ it splits on. */
const CSI_BODY = /^[!\x3c-\x3f]*[\d;]*[\x20-\x2c]*[\x40-\x7e]/

/** Whether a line has colour, which TerminalText draws with ansi-to-react. */
export const hasCsi = (cleaned: string) => cleaned.includes(`${ESC}[`)

/**
 * `text` with each invisible character written as its code point
 * (`markedInvisible`), but in a CSI sequence, which the log draws as
 * colour or drops. An ESC that starts anything else is marked, so no
 * escape sequence a terminal would act on is in a line, and a line that
 * hides text with a right-to-left override or a tag character shows it.
 */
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

/**
 * The line TerminalText draws, before ansi-to-react: without the sequences
 * it can't draw, a coloured line's backspaces and carriage returns applied,
 * as it applies them, and each invisible character a code point.
 */
export function drawnText(text: string): string {
  const cleaned = stripNonColorAnsi(text)
  return hasCsi(cleaned)
    ? markedOutsideCsi(applyCarriageReturns(applyBackspaces(cleaned)))
    : markedInvisible(stripAnsi(cleaned))
}

/**
 * The text TerminalText draws for a line of output (`terminalText.tsx`), so
 * a search matches what is on screen, as today's shownText. A line with
 * colour goes through ansi-to-react, which drops its CSI sequences; any
 * other line shows without its escape sequences. terminalText.test.tsx
 * checks the two agree.
 */
export function shownText(text: string): string {
  const drawn = drawnText(text)
  if (!hasCsi(drawn)) return stripAnsi(drawn)
  const [first = "", ...chunks] = drawn.split(`${ESC}[`)
  return first + chunks.map((chunk) => chunk.replace(CSI_BODY, "")).join("")
}
