import { type DocumentView, didYouMean, place, type SessionSummary } from "@runbooks/core/protocol"
import { PagesContext } from "./blockLink.tsx"
import { useDocument, useEnded, useInstructionMode } from "./following.ts"
import { IssuesBar, WARNINGS_CLASS } from "./issues.tsx"
import { Markdown, unknownParts } from "./markdown.tsx"
import { usePages } from "./pages.tsx"
import { navigationOf } from "./palette/navigation.ts"
import { sectionsOf } from "./palette/sections.ts"
import { usePublished } from "./palette/windowCommands.ts"
import { TrustPrompt } from "./trustPrompt.tsx"
import { WatchNotes } from "./watchNotes.tsx"

export function Runbook({
  session,
  document: opened,
}: {
  readonly session: SessionSummary
  readonly document: DocumentView
}) {
  const document = useDocument() ?? opened
  const unknown = [...unknownParts(document.tree)]
  const hidden = unknown.reduce((total, [, count]) => total + count, 0)
  const ended = useEnded()
  const instructionMode = useInstructionMode()
  const pages = usePages(document)
  const sections = sectionsOf(document)
  usePublished("navigation", navigationOf(sections.list, pages.moves, pages.pages))
  return (
    <PagesContext value={pages.pages}>
      <IssuesBar document={document} runbook={session.path} />
      <article className="runbook markdown-body">
        {ended === undefined ? null : <p className="ended">{ended}</p>}
        {instructionMode ? (
          <p className="instruction-mode">
            Instruction mode: nothing here runs automatically. Each step shows the exact command to
            copy and run yourself.
          </p>
        ) : null}
        <WatchNotes document={document} runbook={session.path} />
        <TrustPrompt document={document} remote={session.remote === true} />
        {document.warnings.length === 0 ? null : (
          <ul className={WARNINGS_CLASS} aria-label="Warnings">
            {document.warnings.map((warning, index) => (
              <li key={index}>
                {`${place(warning.location, session.path)}: ${warning.message}${didYouMean(warning)}`}
              </li>
            ))}
          </ul>
        )}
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
