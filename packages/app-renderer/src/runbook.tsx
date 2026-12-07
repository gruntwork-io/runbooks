/**
 * An open runbook: the bar that counts its issues (`issues.tsx`), the
 * warnings the engine found in it, and its markdown,
 * walked (`markdown.tsx`), as the session holds it now: the page redraws
 * when the session reloads it (`live.ts`). Its name is in the title bar
 * (`titleBar.tsx`), as today's is.
 *
 * An author's style keeps nothing that moves or layers an element
 * (`markdown.tsx`), and the markdown sits in the body's box:
 *
 * - The box clips what is drawn above or below it (`overflow-y: clip`), a
 *   glyph's ink too, so nothing the author styles paints or takes a click
 *   there. It is its own formatting context (`flow-root`), so its
 *   children's margins stay inside it.
 * - The box inside it has a transform, so it is the containing block of
 *   its fixed elements and a stacking context of its own: an element with
 *   `position: fixed` and a high z-index fills it and no more. With the
 *   transform on the clipping box, Chromium clipped its sides too.
 * - Neither clips its sides or scrolls: what the markdown lays out past the
 *   right edge, a block that a table cell or deep nesting pushes there,
 *   widens the pane, which scrolls sideways to it. A box that scrolled
 *   would hold the page bar, which sticks to the pane (`pages.tsx`).
 *
 * The app's header, the warnings, the instruction mode banner,
 * what the page says of the runbook on disk (`watchNotes.tsx`) and the
 * trust prompt (`trustPrompt.tsx`) stay outside it, so the author can't
 * cover or imitate them. The box's styles are style props, set through
 * the CSSOM, so they hold whether or not the stylesheet loads.
 *
 * A runbook with two or more pages shows one at a time (`pages.tsx`), and
 * a link anywhere on the page, its notes' too, shows the page it goes to.
 */
import { type DocumentView, type SessionSummary, didYouMean } from "@runbooks/core/protocol"
import { PagesContext } from "./blockLink.tsx"
import { useDocument, useEnded, useInstructionMode } from "./following.ts"
import { IssuesBar, WARNINGS_CLASS } from "./issues.tsx"
import { Markdown, unknownParts } from "./markdown.tsx"
import { usePages } from "./pages.tsx"
import { navigationOf } from "./palette/navigation.ts"
import { sectionsOf } from "./palette/sections.ts"
import { usePublished } from "./palette/windowCommands.ts"
import { place } from "./place.ts"
import { TrustPrompt } from "./trustPrompt.tsx"
import { WatchNotes } from "./watchNotes.tsx"

export function Runbook({
  session,
  document: opened,
}: {
  readonly session: SessionSummary
  /** The runbook as the window opened it, which it draws until it has read the session. */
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
          // The old app's banner, its dash a colon.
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
