import { cutText } from "@runbooks/core/cut-text"
import { redactSecrets } from "@runbooks/core/domain/vcs/redact"
import { stripAnsi } from "@runbooks/core/protocol"
import type { CutLine } from "@runbooks/core/services/ProcessSpawner"

export interface KeptLines {
  readonly lines: ReadonlyArray<CutLine>
  readonly more?: true
}

export interface ShownText {
  readonly text: string
  readonly more?: true
}

interface Printed {
  readonly shown: ShownText
  readonly log: ReadonlyArray<string>
}

const LOGGED = { line: 16_000, chars: 65_536 }
const LINES_SHOWN = 10
const SHOWN = { line: 1_000, chars: 4_000 }
/** `redactSecrets` knows some logins only by the two words after their host. */
const CUT_WORDS = 3

const isBlank = (char: string | undefined): boolean => char === " " || char === "\t"

function withoutCutWords(text: string): string {
  const start = text.lastIndexOf("\n") + 1
  let end = text.length
  for (let words = 0; words < CUT_WORDS; words++) {
    while (end > start && isBlank(text[end - 1])) end--
    while (end > start && !isBlank(text[end - 1])) end--
  }
  return text.slice(0, end)
}

function redactedLines({ lines }: KeptLines): ReadonlyArray<string> {
  const redacted: string[] = []
  let part: string[] = []
  for (const [at, { line, cut }] of lines.entries()) {
    part.push(stripAnsi(line))
    if (cut === 0 && at < lines.length - 1) continue
    const text = redactSecrets(part.join("\n"))
    redacted.push(...(cut === 0 ? text : `${withoutCutWords(text)}…`).split("\n"))
    part = []
  }
  return redacted.map((line) => line.trim()).filter((line) => line !== "")
}

const cutAt = (text: string, max: number): string =>
  text.length > max ? `${cutText(text, max)}…` : text

function joinedWithin(lines: ReadonlyArray<string>, most: typeof SHOWN): string {
  const kept: string[] = []
  let chars = 0
  for (const line of lines) {
    if (chars > most.chars + 1) break
    const cut = cutAt(line, most.line)
    kept.push(cut)
    chars += cut.length + 1
  }
  return cutAt(kept.join("\n"), most.chars)
}

export function printedOf(kept: KeptLines): Printed {
  const lines = redactedLines(kept)
  const text = joinedWithin(lines.slice(0, LINES_SHOWN), SHOWN)
  const more =
    kept.more === true || kept.lines.some(({ cut }) => cut > 0) || text !== lines.join("\n")
  const log = joinedWithin(kept.more === true ? [...lines, "…"] : lines, LOGGED)
  return {
    shown: { text, ...(more ? { more } : {}) },
    log: log === "" ? [] : log.split("\n"),
  }
}

const encodedChars = (text: string): number => JSON.stringify(text).length - 2

function largestShare(texts: ReadonlyArray<string>, room: number): number {
  let left = room
  const sizes = texts.map(encodedChars).sort((a, b) => a - b)
  for (const [at, size] of sizes.entries()) {
    const even = Math.floor(left / (sizes.length - at))
    if (size > even) return even
    left -= size
  }
  return room
}

function shownWithin(shown: ShownText, most: number): ShownText {
  if (encodedChars(shown.text) <= most) return shown
  let kept = ""
  let chars = 1
  for (const char of shown.text) {
    chars += encodedChars(char)
    if (chars > most) break
    kept += char
  }
  return { text: most < 1 ? "" : `${kept}…`, more: true }
}

export function shareOf(
  texts: ReadonlyArray<string>,
  room: number,
): (shown: ShownText) => ShownText {
  const most = largestShare(texts, room)
  return (shown) => shownWithin(shown, most)
}
