import {
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Clock,
  LoaderCircle,
  type LucideIcon,
  TriangleAlert,
} from "lucide-react"
import { type PointerEvent, useContext } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { WindowCommandsContext } from "../palette/windowCommands.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { ScriptText } from "../scriptText.tsx"
import { landOnRow } from "../step.ts"
import { capitalized, type ChapterRow, type ContentsRow, type Sign, type StepRow } from "./rows.ts"

export const SIGNS: Readonly<Record<Sign, { readonly icon: LucideIcon; readonly words: string }>> =
  {
    notDone: { icon: Circle, words: "not done" },
    waiting: { icon: CircleDashed, words: "waiting" },
    running: { icon: LoaderCircle, words: "running" },
    done: { icon: CircleCheck, words: "done" },
    changesWait: { icon: Clock, words: "done, changes wait" },
    warnings: { icon: TriangleAlert, words: "done, with a warning" },
    failed: { icon: CircleX, words: "failed" },
    stopped: { icon: CircleMinus, words: "stopped" },
    cantRun: { icon: CircleAlert, words: "can't run" },
  }

const nameOf = (row: ContentsRow): string =>
  markedOneLine(row.kind === "section" ? row.section.text : row.name)

function chapterName(row: ChapterRow): string {
  const { done, total, failed, cantRun } = row
  return [
    `${capitalized(row.noun)} ${row.page + 1}: ${nameOf(row)}`,
    ...(total === 0 ? [] : [`${done} of ${total} ${total === 1 ? "step" : "steps"} done`]),
    ...(failed === 0 ? [] : [`${failed} failed`]),
    ...(cantRun === 0 ? [] : [`${cantRun} can't run`]),
  ].join(", ")
}

function labelOf(row: ContentsRow): string {
  if (row.kind === "chapter") return chapterName(row)
  if (row.kind === "section") return nameOf(row)
  return `${nameOf(row)}, ${SIGNS[row.sign].words}${row.next ? ", next step" : ""}`
}

const Title = ({ text }: { readonly text: string }) => (
  <span className="contents-title" data-testid="contents-title">
    <ScriptText text={text} oneLine />
  </span>
)

function ChapterContent({ row }: { readonly row: ChapterRow }) {
  const done = row.total > 0 && row.done === row.total
  return (
    <>
      <span className="contents-number" data-done={done ? "" : undefined}>
        {done ? <CircleCheck aria-hidden className="contents-tick size-3.5" /> : row.page + 1}
      </span>
      <Title text={row.name} />
      {row.total === 0 ? null : (
        <span className="contents-tally" data-done={done ? "" : undefined}>
          {`${row.done}/${row.total}`}
        </span>
      )}
    </>
  )
}

function StepContent({ row }: { readonly row: StepRow }) {
  const Icon = SIGNS[row.sign].icon
  return (
    <>
      <Icon aria-hidden className="contents-mark size-3.5" data-mark={row.sign} />
      <Title text={row.name} />
      {row.next ? <span className="contents-next">Next</span> : null}
    </>
  )
}

/** The whole title as a tooltip while it is cut, and under it why a step waits. */
const tooltip =
  (row: ContentsRow) =>
  ({ currentTarget }: PointerEvent<HTMLElement>) => {
    const title = currentTarget.querySelector(".contents-title")
    const cut = title !== null && title.scrollHeight > title.clientHeight
    const why = row.kind === "step" ? row.why : undefined
    currentTarget.title = [
      ...(cut ? [nameOf(row)] : []),
      ...(why === undefined ? [] : [markedOneLine(why)]),
    ].join("\n")
  }

export function ContentsRows({
  rows,
  here,
  tabStop,
}: {
  readonly rows: ReadonlyArray<ContentsRow>
  readonly here: string | undefined
  readonly tabStop: string | undefined
}) {
  const commands = useContext(WindowCommandsContext)
  return rows.map((row) => {
    const at = row.key === here
    const onScreen = row.kind === "chapter" && row.current
    const why = row.kind === "step" ? row.why : undefined
    return (
      <li key={row.key}>
        <button
          type="button"
          className="contents-row"
          tabIndex={row.key === tabStop ? 0 : -1}
          data-key={row.key}
          data-kind={row.kind}
          data-text={nameOf(row)}
          data-outside={row.kind !== "chapter" && row.outside ? "" : undefined}
          data-deep={row.kind === "section" && row.deep ? "" : undefined}
          data-state-mark={row.kind === "step" ? row.sign : undefined}
          data-here={at ? "" : onScreen ? "chapter" : undefined}
          aria-label={labelOf(row)}
          aria-description={why === undefined ? undefined : markedOneLine(why)}
          aria-current={at ? "location" : onScreen ? "page" : undefined}
          onPointerEnter={tooltip(row)}
          onClick={() => {
            ignoreRepeatedClicks()
            if (commands !== undefined) landOnRow(commands.published.get(), row)
          }}
        >
          {row.kind === "chapter" ? (
            <ChapterContent row={row} />
          ) : row.kind === "section" ? (
            <Title text={row.section.text} />
          ) : (
            <StepContent row={row} />
          )}
        </button>
      </li>
    )
  })
}
