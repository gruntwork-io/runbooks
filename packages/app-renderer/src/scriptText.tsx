/**
 * A script's text as a window draws it (`nextRun.tsx`, `sourceView.tsx`),
 * each invisible character in it (`INVISIBLE_CHARACTER`, the rule a next
 * run counts them with) drawn as a mark that names its code point, in its
 * place. The window finds them itself: the engine lists only the first
 * (`NextRunScript.invisible`), and counts the rest. The character itself
 * is never drawn, so one that reorders the text around it (Trojan Source,
 * CVE-2021-42574) can't.
 *
 * A run of one character is one mark, with how many it holds, so a
 * script padded with thousands draws one. Past `MAX_MARKS` marks the rest
 * of the text isn't drawn, and the text says so: the page stays small
 * whatever a script holds, and nothing past it is drawn raw.
 */
import type { ReactNode } from "react"
import { INVISIBLE_CHARACTER } from "@runbooks/core/protocol"

/** The marks one text draws, at most: past them the text stops, saying so. */
export const MAX_MARKS = 1_000

/** A code point as Unicode names it: U+202E, U+00AD. */
export const codePointName = (codePoint: number): string =>
  `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`

const COUNT = new Intl.NumberFormat("en-US")

/** A run of one invisible character: where it starts and ends, and where a person finds it. */
interface Run {
  readonly at: number
  end: number
  readonly codePoint: number
  count: number
  readonly line: number
  readonly column: number
}

/** The mark for `run`: its code point, and how many when more than one. */
function Mark({ run }: { readonly run: Run }) {
  const name = codePointName(run.codePoint)
  const where = `line ${run.line}, column ${run.column}`
  return run.count === 1 ? (
    <mark className="next-run-invisible" title={`An invisible character, ${name}, at ${where}`}>
      {name}
    </mark>
  ) : (
    <mark
      className="next-run-invisible"
      title={`${COUNT.format(run.count)} invisible characters, each ${name}, from ${where}`}
    >
      {`${name} ×${COUNT.format(run.count)}`}
    </mark>
  )
}

/** `text` with each invisible character in it drawn as a mark that names its code point, in its place. */
export function ScriptText({ text }: { readonly text: string }): ReactNode {
  return marked(text)
}

/** `text`, drawn as `ScriptText` draws it: one pass, a plain function, which the compiler leaves as it is. */
function marked(text: string): ReactNode {
  const scan = new RegExp(INVISIBLE_CHARACTER.source, "gu")
  const drawn: ReactNode[] = []
  // Where the text not yet drawn starts, and the run of one character not yet marked.
  let from = 0
  let run: Run | undefined
  let marks = 0
  // Where the person finds a run: its line from 1, and its column in UTF-16 units, as the engine says.
  let line = 1
  let lineStart = 0
  let nextBreak = text.indexOf("\n")
  const mark = (done: Run) => {
    drawn.push(text.slice(from, done.at), <Mark key={done.at} run={done} />)
    from = done.end
    marks++
  }
  for (const found of text.matchAll(scan)) {
    const codePoint = found[0].codePointAt(0) ?? 0
    const end = found.index + found[0].length
    if (run !== undefined && run.end === found.index && run.codePoint === codePoint) {
      run.end = end
      run.count++
      continue
    }
    if (run !== undefined) mark(run)
    if (marks === MAX_MARKS) {
      drawn.push(
        text.slice(from, found.index),
        <span key="cut" className="next-run-cut">
          {`[The rest isn't drawn: it holds more invisible characters than the window marks, ${COUNT.format(MAX_MARKS)}. A run runs all of it.]`}
        </span>,
      )
      return drawn
    }
    while (nextBreak >= 0 && nextBreak < found.index) {
      line++
      lineStart = nextBreak + 1
      nextBreak = text.indexOf("\n", lineStart)
    }
    run = { at: found.index, end, codePoint, count: 1, line, column: found.index - lineStart + 1 }
  }
  if (run === undefined) return text
  mark(run)
  drawn.push(text.slice(from))
  return drawn
}
