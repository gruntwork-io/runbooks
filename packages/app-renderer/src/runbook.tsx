import type { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import { PagesContext } from "./blockLink.tsx"
import { useDocument, useEnded, useInstructionMode } from "./following.ts"
import { IssuesBar } from "./issues.tsx"
import { Markdown, unknownParts } from "./markdown.tsx"
import { usePages } from "./pages.tsx"
import { navigationOf } from "./palette/navigation.ts"
import { sectionsOf } from "./palette/sections.ts"
import { usePublished } from "./palette/windowCommands.ts"
import type { Place } from "./place.ts"
import { useReturning } from "./returning.ts"
import { TrustPrompt } from "./trustPrompt.tsx"
import { WatchNotes } from "./watchNotes.tsx"

export function Runbook({
  session,
  document: opened,
  place,
}: {
  readonly session: SessionSummary
  readonly document: DocumentView
  readonly place?: Place | undefined
}) {
  const document = useDocument() ?? opened
  const unknown = [...unknownParts(document.tree)]
  const hidden = unknown.reduce((total, [, count]) => total + count, 0)
  const ended = useEnded()
  const instructionMode = useInstructionMode()
  const pages = usePages(document, place?.page)
  const sections = sectionsOf(document)
  const article = useReturning({
    session: session.session,
    document,
    sections,
    moves: pages.moves,
    moved: pages.moved,
    place,
  })
  usePublished("navigation", navigationOf(sections.list, pages.moves, pages.pages))
  return (
    <PagesContext value={pages.pages}>
      <article className="runbook markdown-body" ref={article}>
        {ended === undefined ? null : <p className="ended">{ended}</p>}
        {instructionMode ? (
          <p className="instruction-mode">
            Instruction mode: nothing here runs automatically. Each step shows the exact command to
            copy and run yourself.
          </p>
        ) : null}
        <WatchNotes document={document} runbook={session.path} />
        <TrustPrompt document={document} remote={session.remote === true} />
        <IssuesBar document={document} runbook={session.path} />
        {hidden === 0 ? null : (
          <p className="unknown-parts">
            {`This window can't show ${hidden === 1 ? "1 part" : `${hidden} parts`} of the runbook yet, so it shows their text: ${unknown.map(([label, count]) => `${label} (${count})`).join(", ")}.`}
          </p>
        )}
        <div
          className="runbook-body"
          style={{ display: "flow-root", overflowY: "clip" }}
          onClick={pages.onClick}
        >
          <div style={{ transform: "translate(0)" }}>
            <Markdown
              document={document}
              runbook={session.path}
              session={session.session}
              page={pages.draw}
              sections={sections.ids}
            />
          </div>
        </div>
      </article>
    </PagesContext>
  )
}
