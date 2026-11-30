/**
 * The terminal escape sequences in a run's log, as today's log view reads
 * them (web/src/lib/logs.ts). Found by character, not by regex: a regex
 * that matches the escape character trips no-control-regex
 * (packages/core/src/domain/gitAuth/live.ts reads control characters the
 * same way).
 */

const ESC = "\u001b"
const BEL = "\u0007"
/** OSC's other end: ESC \. */
const ST = `${ESC}\\`

const isLetter = (char: string | undefined) => char !== undefined && /^[a-zA-Z]$/u.test(char)

/** What a regex's `.` matches: any character but a line terminator. */
const isAny = (char: string | undefined) =>
  char !== undefined && char !== "\n" && char !== "\r" && char !== " " && char !== " "

/**
 * The end of the sequence that starts with the ESC at `at`, or -1 when none
 * does, as today's ANSI_REGEX matches one:
 *
 * - CSI: ESC [, parameters (digits, `;`, `?`), a letter. Colours, cursor moves.
 * - OSC: ESC ], up to its BEL; else up to the last ST; else up to the next
 *   ESC, or the end. Titles, links.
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
  if (next === "]") {
    const bel = text.indexOf(BEL, at + 2)
    if (bel >= 0) return bel + 1
    const st = text.lastIndexOf(ST)
    if (st >= at + 2) return st + ST.length
    const esc = text.indexOf(ESC, at + 2)
    return esc < 0 ? text.length : esc
  }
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
