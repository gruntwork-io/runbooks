import { useLayoutEffect, useRef, useState } from "react"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { BeforeList } from "./BeforeList.tsx"
import { CheckedTools } from "./CheckedTools.tsx"
import { groupsOf } from "./groups.ts"
import type { CheckFindings } from "./results.ts"
import { prerequisitesShape } from "./shape.ts"
import type { Markdown, Props } from "./toolParts.tsx"

function levelHeadings(view: HTMLElement): void {
  const page = view.closest("[data-runbook-page], .runbook-body")
  const last = Array.from(page?.querySelectorAll("h1, h2, h3, h4, h5, h6") ?? [])
    .filter(
      (heading) =>
        heading.closest('[data-class]:not([data-class="display"])') === null &&
        (view.compareDocumentPosition(heading) & view.DOCUMENT_POSITION_PRECEDING) !== 0,
    )
    .at(-1)
  const level = last === undefined ? 2 : Math.min(6, Number(last.tagName.slice(1)) + 1)
  view
    .querySelectorAll('[role="heading"]')
    .forEach((heading) => heading.setAttribute("aria-level", `${level}`))
}

export function PrerequisitesView({
  props,
  markdown,
  status,
  findings,
  sessionFolder,
}: {
  readonly props: Props
  readonly markdown: Markdown
  readonly status: BlockStatus | undefined
  readonly findings?: CheckFindings
  readonly sessionFolder?: string
}) {
  const [held, setHeld] = useState<CheckFindings>()
  const [hints, setHints] = useState(false)
  const [opened, setOpened] = useState(false)
  const view = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (view.current !== null) levelHeadings(view.current)
  })
  const running = status?._tag === "Running"
  const stopped = status?._tag === "Failed" && status.error._tag === "TaskCancelled"
  const shown = running || stopped ? held : findings
  if (shown !== held) setHeld(shown)
  const groups = shown === undefined ? undefined : groupsOf(props.yaml, shown, sessionFolder)
  if (opened && groups?.every(({ name }) => name !== "fix") === true) setOpened(false)
  return (
    <div ref={view} className="mb-3 grid grid-cols-[minmax(0,1fr)] gap-3 text-sm">
      {stopped ? (
        <p className="m-0 text-sm font-semibold text-muted-foreground">
          {groups === undefined
            ? "The check was stopped, so there are no results."
            : "The check was stopped. These results are from the check before it."}
        </p>
      ) : null}
      {groups === undefined ? (
        <BeforeList
          list={props.yaml}
          markdown={markdown}
          hints={hints}
          onHints={() => setHints(!hints)}
        />
      ) : (
        <CheckedTools
          groups={groups}
          markdown={markdown}
          running={running}
          earlier={running || stopped}
          opened={opened}
          onToggle={() => setOpened(!opened)}
        />
      )}
    </div>
  )
}

PrerequisitesView.shapes = [prerequisitesShape] as const
