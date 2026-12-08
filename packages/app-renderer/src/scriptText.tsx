/**
 * A script's text as a window draws it (`nextRun.tsx`, `sourceView.tsx`),
 * each invisible character in it (`INVISIBLE_CHARACTER`, the rule a next
 * run counts them with) drawn as a mark that names its code point, in its
 * place. The window finds them itself: the engine lists only the first
 * (`NextRunScript.invisible`), and counts the rest. The character itself
 * is never drawn, so one that reorders the text around it (Trojan Source,
 * CVE-2021-42574) can't.
 *
 * Text meant as one line, such as a folder's name, has its line breaks and
 * tabs marked too (`oneLine`): drawn, one would pass for a space.
 *
 * A run of one character is one mark, with how many it holds, so a
 * script padded with thousands draws one. Past `MAX_MARKS` marks the rest
 * of the text isn't drawn, and the text says so: the page stays small
 * whatever a script holds, and nothing past it is drawn raw.
 *
 * A text drawn in colours (`classed`, a Files card's syntax tokens) has
 * its marks as any text has: each run is the one it would be in the whole
 * text, with the line and column it has there, wherever the colours split
 * it. A mark stands between the coloured parts of the text, which keep
 * their classes on either side of it, so no element is inside another.
 *
 * A script in a box to copy (`ScriptCode`: instruction mode's command, a
 * next run's script, a source view, fenced code in the runbook's text)
 * is drawn so, and a copy of any of it puts the script's own characters on
 * the clipboard, not the marks: the person pastes what a run would run,
 * and the marks showed them what is in it.
 */
import type { ClipboardEvent, ReactNode } from "react"
import {
  charactersIn,
  codePointName,
  INVISIBLE_CHARACTER,
  MAX_MARKS,
} from "@runbooks/core/protocol"

const COUNT = new Intl.NumberFormat("en-US")

/** The characters one line of text marks besides `INVISIBLE_CHARACTER`'s: a script keeps them. */
const LINE_BREAK = /[\t\n\r]/u

/** The characters one line of text marks: `INVISIBLE_CHARACTER`'s and `LINE_BREAK`'s. */
const ONE_LINE = new RegExp(`${INVISIBLE_CHARACTER.source}|${LINE_BREAK.source}`, "u")

/** The class of the note where a text stops past its marks (app.css). */
const CUT_CLASS = "next-run-cut"

/** A part of a text and the classes it is drawn in: a Files card's syntax token. */
type ClassedRun = readonly [classes: string, run: string]

/** A run of one invisible character: where it starts and ends, and where a person finds it. */
interface Run {
  readonly at: number
  end: number
  readonly codePoint: number
  count: number
  /** Absent in one line of text. */
  readonly line: number | undefined
  readonly column: number
}

/** The mark for `run`: its code point, and how many when more than one. */
function Mark({ run }: { readonly run: Run }) {
  const name = codePointName(run.codePoint)
  const where =
    run.line === undefined ? `column ${run.column}` : `line ${run.line}, column ${run.column}`
  // What the mark stands for, as digits: a copy of the text it is in puts the characters themselves.
  const stands = { "data-code-point": run.codePoint, "data-count": run.count }
  return run.count === 1 ? (
    <mark
      className="next-run-invisible"
      title={`An invisible character, ${name}, at ${where}`}
      {...stands}
    >
      {name}
    </mark>
  ) : (
    <mark
      className="next-run-invisible"
      title={`${COUNT.format(run.count)} invisible characters, each ${name}, from ${where}`}
      {...stands}
    >
      {`${name} ×${COUNT.format(run.count)}`}
    </mark>
  )
}

/** `text` with each invisible character in it drawn as a mark that names its code point, in its place. */
export function ScriptText({
  text,
  oneLine = false,
  classed,
}: {
  readonly text: string
  /** Text meant as one line: its line breaks and tabs are marked too. */
  readonly oneLine?: boolean
  /**
   * The text in parts, each drawn in a span with its classes, none for the
   * classes "": the parts, joined, are `text`. Parts that aren't, whatever
   * their length, are ignored, and `text` is drawn as plain text.
   */
  readonly classed?: ReadonlyArray<ClassedRun> | undefined
}): ReactNode {
  return marked(text, oneLine, classed).drawn
}

/**
 * How many invisible characters of `text` the window leaves undrawn: none
 * unless it holds more runs of them than `MAX_MARKS`.
 */
export function undrawnCharacters(text: string): number {
  return marked(text, false, undefined).undrawn
}

/**
 * Pushes onto a drawing the part of `text` from `from` to `to`, which
 * `classed` draws in spans; plain, the part is one text. It is asked for
 * the parts in the text's order.
 */
function partDrawer(
  text: string,
  classed: ReadonlyArray<ClassedRun> | undefined,
): (drawn: ReactNode[], from: number, to: number) => void {
  if (classed === undefined || classed.map(([, run]) => run).join("") !== text)
    return (drawn, from, to) => {
      drawn.push(text.slice(from, to))
    }
  // The run the next part starts in, and where that run starts in the text.
  let index = 0
  let start = 0
  return (drawn, from, to) => {
    let at = from
    while (at < to) {
      const current = classed[index]
      if (current === undefined) throw new Error(`The runs end at ${start}, before ${to}.`)
      const [classes, run] = current
      if (start + run.length <= at) {
        start += run.length
        index++
        continue
      }
      const stop = Math.min(to, start + run.length)
      const part = run.slice(at - start, stop - start)
      drawn.push(
        classes === "" ? (
          part
        ) : (
          <span key={`part-${at}`} className={classes}>
            {part}
          </span>
        ),
      )
      at = stop
    }
  }
}

/**
 * `text`, drawn as `ScriptText` draws it, and how many invisible characters
 * the drawing leaves out: one pass, a plain function, which the compiler
 * leaves as it is.
 */
function marked(
  text: string,
  oneLine: boolean,
  classed: ReadonlyArray<ClassedRun> | undefined,
): { readonly drawn: ReactNode; readonly undrawn: number } {
  const characters = oneLine ? ONE_LINE : INVISIBLE_CHARACTER
  const drawn: ReactNode[] = []
  const draw = partDrawer(text, classed)
  // Where the text not yet drawn starts, and the run of one character not yet marked.
  let from = 0
  let run: Run | undefined
  let marks = 0
  // Where the person finds a run: its line from 1, and its column in UTF-16 units, as the engine says.
  let line = 1
  let lineStart = 0
  let nextBreak = text.indexOf("\n")
  const mark = (done: Run) => {
    draw(drawn, from, done.at)
    drawn.push(<Mark key={done.at} run={done} />)
    from = done.end
    marks++
  }
  for (const found of charactersIn(text, characters)) {
    const codePoint = found.text.codePointAt(0) ?? 0
    const end = found.index + found.text.length
    if (run !== undefined && run.end === found.index && run.codePoint === codePoint) {
      run.end = end
      run.count++
      continue
    }
    if (run !== undefined) mark(run)
    if (marks === MAX_MARKS) {
      draw(drawn, from, found.index)
      const undrawn = Array.from(charactersIn(text.slice(found.index), characters)).length
      drawn.push(
        <span key="cut" className={CUT_CLASS}>
          {`[The rest isn't drawn: ${COUNT.format(undrawn)} more invisible ${undrawn === 1 ? "character" : "characters"}, past the first ${COUNT.format(MAX_MARKS)} marks. The text itself is whole.]`}
        </span>,
      )
      return { drawn, undrawn }
    }
    while (nextBreak >= 0 && nextBreak < found.index) {
      line++
      lineStart = nextBreak + 1
      nextBreak = text.indexOf("\n", lineStart)
    }
    run = oneLine
      ? { at: found.index, end, codePoint, count: 1, line: undefined, column: found.index + 1 }
      : { at: found.index, end, codePoint, count: 1, line, column: found.index - lineStart + 1 }
  }
  if (run === undefined && classed === undefined) return { drawn: text, undrawn: 0 }
  if (run !== undefined) mark(run)
  draw(drawn, from, text.length)
  return { drawn, undrawn: 0 }
}

/**
 * A script in a box, as instruction mode draws a command: `ScriptText`'s
 * marks in place of its invisible characters, and a copy of any part of it
 * (a click that selects it all, a drag, the keyboard) puts the part of the
 * script it covers on the clipboard as the script holds it, a mark it
 * reaches into whole. A script with none to mark is copied as the browser
 * copies it, as is a copy that runs past the box: its marks come out as
 * text then, never as the characters.
 */
export function ScriptCode({
  text,
  language,
  className,
  label,
}: {
  readonly text: string
  readonly language?: string | undefined
  readonly className?: string | undefined
  /** The box's accessible name. */
  readonly label?: string | undefined
}): ReactNode {
  return (
    <pre className={className} aria-label={label} onCopy={(event) => copyScript(event, text)}>
      <code className={language === undefined ? undefined : `language-${language}`}>
        <ScriptText text={text} />
      </code>
    </pre>
  )
}

/** Puts on the clipboard the part of `text` the selection covers, when the box `event` is of draws it with marks. */
function copyScript(event: ClipboardEvent<HTMLElement>, text: string): void {
  const box = event.currentTarget
  const code = box.querySelector("code")
  const selection = box.ownerDocument.getSelection()
  if (code === null || selection === null || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  if (!box.contains(range.startContainer) || !box.contains(range.endContainer)) return
  if (code.querySelector(`[data-code-point], .${CUT_CLASS}`) === null) return
  const covered = scriptCovered(code, text, range)
  if (covered === undefined || covered === "") return
  event.clipboardData.setData("text/plain", covered)
  event.preventDefault()
}

/**
 * What a part of a script's drawing stands for in the script, in UTF-16
 * units: a text part its own length, a mark its run, the note that the
 * text stops `rest` of it.
 */
function standsFor(part: Node, rest: number): number {
  if (part instanceof Text) return part.data.length
  if (!(part instanceof Element)) return 0
  if (part.classList.contains(CUT_CLASS)) return rest
  const count = Number(part.getAttribute("data-count"))
  const codePoint = Number(part.getAttribute("data-code-point"))
  return count * String.fromCodePoint(codePoint).length
}

/**
 * The part of the script `text` that `range` covers in `code`, which draws
 * it (`ScriptText`): the range's ends are places in the drawing, which is
 * text, marks and perhaps the note that it stops, each standing for a part
 * of the script, so each end is a place in the script. A mark a range
 * reaches into is covered whole; the note, to the script's end. It is
 * `undefined` when the drawing's parts don't add up to the script, so a
 * drawing that isn't the script's is never copied as if it were.
 */
function scriptCovered(code: Element, text: string, range: Range): string | undefined {
  const parts = Array.from(code.childNodes)
  const starts: number[] = []
  let end = 0
  for (const part of parts) {
    starts.push(end)
    end += standsFor(part, text.length - end)
  }
  if (end !== text.length) return undefined
  const whole = code.ownerDocument.createRange()
  whole.selectNodeContents(code)
  const placeOf = (container: Node, offset: number, side: "start" | "end"): number => {
    if (!code.contains(container))
      return whole.comparePoint(container, offset) < 0 ? 0 : text.length
    // Between the parts: before the one at `offset`.
    if (container === code) return starts[offset] ?? text.length
    const index = parts.findIndex((part) => part.contains(container))
    const from = starts[index] ?? 0
    // In a text part, at a character of it.
    if (parts[index] === container && container instanceof Text) return from + offset
    return side === "start" ? from : (starts[index + 1] ?? text.length)
  }
  return text.slice(
    placeOf(range.startContainer, range.startOffset, "start"),
    placeOf(range.endContainer, range.endOffset, "end"),
  )
}
