import { Fragment, type MouseEvent, type ReactNode } from "react"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { markedInvisible } from "@runbooks/core/protocol"
import type { FaultyTool, ToolGroup, UnmetList } from "./groups.ts"
import { NOT_CHECKED } from "./results.ts"
import type { Markdown, Props, Row } from "./toolParts.tsx"

type Unmet = FaultyTool | UnmetList
type MessageProp = "successMessage" | "warnMessage" | "failMessage" | "runningMessage"

const FAULTS: Record<FaultyTool["status"], string> = {
  missing: "not found",
  wrongVersion: "wrong version",
  unknownVersion: "version unknown",
  broken: "doesn't run",
}

function nameOf(unmet: Unmet): string {
  if (unmet._tag === "Faulty") return unmet.tool.name
  const names = unmet.requirement.tools.map(({ name }) => name)
  const all = `${names.slice(0, -1).join(", ")} or ${names.slice(-1).join("")}`
  return names.length === 2 ? `either ${all}` : `one of ${all}`
}
const faultOf = (unmet: Unmet): string =>
  unmet._tag === "Faulty" ? ` (${FAULTS[unmet.status]})` : ""

export const rowOf = (rows: string, unmet: Unmet): Row => ({
  id: `${rows}-${unmet._tag === "Faulty" ? unmet.place.join("-") : unmet.at}`,
  tabIndex: -1,
  "aria-label": `${nameOf(unmet)}${faultOf(unmet)}`,
})

const unmetIn = (
  groups: ReadonlyArray<ToolGroup> | undefined,
  name: "fix" | "without",
): ReadonlyArray<Unmet> =>
  groups
    ?.find((group) => group.name === name)
    ?.entries.flatMap((entry) =>
      entry._tag === "Faulty" || entry._tag === "AnyOf" ? [entry] : [],
    ) ?? []

const oneByOne = (unmet: ReadonlyArray<Unmet>): ReadonlyArray<FaultyTool> =>
  unmet.flatMap((each) => (each._tag === "AnyOf" ? each.tools : [each]))

function goTo(event: MouseEvent<HTMLAnchorElement>, id: string): void {
  event.preventDefault()
  const row = event.currentTarget.ownerDocument.getElementById(id)
  row?.scrollIntoView({ block: "nearest" })
  row?.focus({ preventScroll: true, focusVisible: true })
}

function LinkedNames({ fix, rows }: { readonly fix: ReadonlyArray<Unmet>; readonly rows: string }) {
  return fix.map((unmet, at) => {
    const { id } = rowOf(rows, unmet)
    return (
      <Fragment key={id}>
        {at === 0 ? null : ", "}
        <a
          href={`#${id}`}
          className="text-inherit underline underline-offset-2"
          onClick={(event) => goTo(event, id)}
        >
          {nameOf(unmet)}
        </a>
        {faultOf(unmet)}
      </Fragment>
    )
  })
}

const under = (message: ReactNode, names: ReactNode): ReactNode => (
  <>
    {message} <span className="block">{names}</span>
  </>
)

/** `undefined` leaves the line to the frame. */
export function lineOf({
  props,
  markdown,
  status,
  groups,
  rows,
}: {
  readonly props: Props
  readonly markdown: Markdown
  readonly status: BlockStatus | undefined
  readonly groups: ReadonlyArray<ToolGroup> | undefined
  readonly rows: string
}): ReactNode {
  const own = (prop: MessageProp): ReactNode => {
    const written = props[prop]
    if (written === undefined || written.trim() === "") return undefined
    return markdown[prop] ?? markedInvisible(written)
  }
  const without = oneByOne(unmetIn(groups, "without"))
  switch (status?._tag) {
    case undefined:
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return undefined
    case "Idle":
      return "Not checked yet."
    case "Running":
      return own("runningMessage") ?? "Checking the tools…"
    case "Done": {
      if (groups === undefined && status.outcome !== "success") return undefined
      if (without.length === 0)
        return own("successMessage") ?? "The tools this runbook needs are installed."
      const names = without.map((tool) => `${nameOf(tool)}${faultOf(tool)}`).join(", ")
      const optional = `Optional tools that didn't pass: ${names}.`
      const message = own("warnMessage")
      return message === undefined ? `You can go on. ${optional}` : under(message, optional)
    }
    case "Failed": {
      const { error } = status
      if (error._tag === "TaskCancelled")
        return groups === undefined
          ? "The check was stopped, so there are no results."
          : "The check was stopped. These results are from the check before it."
      const fix = unmetIn(groups, "fix")
      if (fix.length === 0)
        return error._tag === "TaskFailed" && error.message.startsWith(NOT_CHECKED)
          ? markedInvisible(error.message)
          : undefined
      const rest =
        without.length === 0 ? "" : ` You can do without: ${without.map(nameOf).join(", ")}.`
      const names = (
        <>
          <LinkedNames fix={fix} rows={rows} />.{rest}
        </>
      )
      const message = own("failMessage")
      return message === undefined ? (
        <>Fix these, then check again: {names}</>
      ) : (
        under(message, <>To fix: {names}</>)
      )
    }
  }
}
