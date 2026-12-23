import {
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  LoaderCircle,
  type LucideIcon,
  TriangleAlert,
} from "lucide-react"
import { type ComponentType, type PointerEvent, type ReactNode, useContext } from "react"
import { flushSync } from "react-dom"
import { markedOneLine } from "@runbooks/core/protocol"
import { ignoreHeldKey } from "../heldKey.ts"
import type { Published } from "../palette/commands.ts"
import { WindowCommandsContext } from "../palette/windowCommands.ts"
import { ScriptText } from "../scriptText.tsx"
import { landOnHeading, landOnStep } from "../step.ts"
import { capitalized, type ChapterRow, type ContentsRow, type Sign, type StepRow } from "./rows.ts"

const SIGNS: Readonly<Record<Sign, { readonly icon: LucideIcon; readonly words: string }>> = {
  notDone: { icon: Circle, words: "not done" },
  waiting: { icon: CircleDashed, words: "waiting" },
  running: { icon: LoaderCircle, words: "running" },
  done: { icon: CircleCheck, words: "done" },
  warnings: { icon: TriangleAlert, words: "done, with warnings" },
  failed: { icon: CircleX, words: "failed" },
  cancelled: { icon: CircleMinus, words: "cancelled" },
  cantRun: { icon: CircleAlert, words: "can't run" },
}

/** What the element around a row is given: a menu's item, or a button beside the runbook. */
export interface RowProps {
  readonly children: ReactNode
  readonly className: string
  readonly "data-key": string
  readonly "data-kind": ContentsRow["kind"]
  readonly "data-outside": "" | undefined
  readonly "data-deep": "" | undefined
  readonly "data-state-mark": Sign | undefined
  /** Empty on the row the reader is at, "chapter" on the chapter on screen. */
  readonly "data-here": "" | "chapter" | undefined
  readonly "aria-label": string
  readonly "aria-description": string | undefined
  readonly "aria-current": "location" | "page" | undefined
  /** What a person types to reach the row. */
  readonly textValue: string
  readonly onPointerEnter: (event: PointerEvent<HTMLElement>) => void
  readonly onChoose: () => void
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
  <span className="contents-title">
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

function choose(published: Published, row: ContentsRow): void {
  ignoreHeldKey()
  if (row.kind === "step") return landOnStep(published, row.index, "info")
  if (row.kind === "section") return landOnHeading(published, row.section)
  published.files?.revealRunbook()
  flushSync(() => published.navigation?.pages?.goTo(row.page))
}

export function ContentsRows({
  rows,
  here,
  row: Row,
}: {
  readonly rows: ReadonlyArray<ContentsRow>
  readonly here: string | undefined
  readonly row: ComponentType<RowProps>
}) {
  const commands = useContext(WindowCommandsContext)
  return rows.map((row) => {
    const at = row.key === here
    const onScreen = row.kind === "chapter" && row.current
    const why = row.kind === "step" ? row.why : undefined
    return (
      <Row
        key={row.key}
        className="contents-row"
        data-key={row.key}
        data-kind={row.kind}
        data-outside={row.kind !== "chapter" && row.outside ? "" : undefined}
        data-deep={row.kind === "section" && row.deep ? "" : undefined}
        data-state-mark={row.kind === "step" ? row.sign : undefined}
        data-here={at ? "" : onScreen ? "chapter" : undefined}
        aria-label={labelOf(row)}
        aria-description={why === undefined ? undefined : markedOneLine(why)}
        aria-current={at ? "location" : onScreen ? "page" : undefined}
        textValue={nameOf(row)}
        onPointerEnter={tooltip(row)}
        onChoose={() => {
          if (commands !== undefined) choose(commands.published.get(), row)
        }}
      >
        {row.kind === "chapter" ? (
          <ChapterContent row={row} />
        ) : row.kind === "section" ? (
          <Title text={row.section.text} />
        ) : (
          <StepContent row={row} />
        )}
      </Row>
    )
  })
}
