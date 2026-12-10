import type { ClipboardEvent, ReactNode } from "react"
import {
  charactersIn,
  codePointName,
  INVISIBLE_CHARACTER,
  MAX_MARKS,
} from "@runbooks/core/protocol"

const COUNT = new Intl.NumberFormat("en-US")

const LINE_BREAK = /[\t\n\r]/u

const ONE_LINE = new RegExp(`${INVISIBLE_CHARACTER.source}|${LINE_BREAK.source}`, "u")

const CUT_CLASS = "next-run-cut"

type ClassedRun = readonly [classes: string, run: string]

interface Run {
  readonly at: number
  end: number
  readonly codePoint: number
  count: number
  readonly line: number | undefined
  readonly column: number
}

function Mark({ run }: { readonly run: Run }) {
  const name = codePointName(run.codePoint)
  const where =
    run.line === undefined ? `column ${run.column}` : `line ${run.line}, column ${run.column}`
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

export function ScriptText({
  text,
  oneLine = false,
  classed,
}: {
  readonly text: string
  readonly oneLine?: boolean
  readonly classed?: ReadonlyArray<ClassedRun> | undefined
}): ReactNode {
  return marked(text, oneLine, classed).drawn
}

export function undrawnCharacters(text: string): number {
  return marked(text, false, undefined).undrawn
}

function partDrawer(
  text: string,
  classed: ReadonlyArray<ClassedRun> | undefined,
): (drawn: ReactNode[], from: number, to: number) => void {
  if (classed === undefined || classed.map(([, run]) => run).join("") !== text)
    return (drawn, from, to) => {
      drawn.push(text.slice(from, to))
    }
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

function marked(
  text: string,
  oneLine: boolean,
  classed: ReadonlyArray<ClassedRun> | undefined,
): { readonly drawn: ReactNode; readonly undrawn: number } {
  const characters = oneLine ? ONE_LINE : INVISIBLE_CHARACTER
  const drawn: ReactNode[] = []
  const draw = partDrawer(text, classed)
  let from = 0
  let run: Run | undefined
  let marks = 0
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

export function ScriptCode({
  text,
  language,
  className,
  label,
}: {
  readonly text: string
  readonly language?: string | undefined
  readonly className?: string | undefined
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

function standsFor(part: Node, rest: number): number {
  if (part instanceof Text) return part.data.length
  if (!(part instanceof Element)) return 0
  if (part.classList.contains(CUT_CLASS)) return rest
  const count = Number(part.getAttribute("data-count"))
  const codePoint = Number(part.getAttribute("data-code-point"))
  return count * String.fromCodePoint(codePoint).length
}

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
    if (container === code) return starts[offset] ?? text.length
    const index = parts.findIndex((part) => part.contains(container))
    const from = starts[index] ?? 0
    if (parts[index] === container && container instanceof Text) return from + offset
    return side === "start" ? from : (starts[index + 1] ?? text.length)
  }
  return text.slice(
    placeOf(range.startContainer, range.startOffset, "start"),
    placeOf(range.endContainer, range.endOffset, "end"),
  )
}
