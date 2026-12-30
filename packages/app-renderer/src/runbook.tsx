import { useContext, useEffect, useLayoutEffect, useRef } from "react"
import type { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { PagesContext } from "./blockLink.tsx"
import { useHere } from "./contents/here.ts"
import { allRowsOf, contentsRowsOf } from "./contents/rows.ts"
import { useWaitingBlocks } from "./files/pendingStore.ts"
import {
  useBlockViews,
  useDocument,
  useEnded,
  useInstructionMode,
  useShownViews,
} from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { IssuesBar } from "./issues.tsx"
import { placesOf } from "./links/names.ts"
import { PlacesContext } from "./links/placeLink.tsx"
import { lendFocus } from "./lendFocus.ts"
import { unknownParts } from "./markdown.tsx"
import { useNext } from "./nextStep.tsx"
import { usePages } from "./pages.tsx"
import { navigationOf } from "./palette/navigation.ts"
import { sectionsOf, shownSections } from "./palette/sections.ts"
import {
  usePublished,
  usePublishedBeforePaint,
  WindowCommandsContext,
} from "./palette/windowCommands.ts"
import type { Place } from "./place.ts"
import { useProgress } from "./progress.tsx"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { useReturning } from "./returning.ts"
import { followRowPlace } from "./rowPlace.ts"
import { RunbookMarkdown } from "./runbookMarkdown.tsx"
import { followStepFocus } from "./stepFocus.ts"
import { runbookNameOf } from "./titleBar.tsx"
import { TrustAsked, TrustPrompt } from "./trustPrompt.tsx"
import { WatchNotes } from "./watchNotes.tsx"

function InstructionModeBanner() {
  const commands = useContext(WindowCommandsContext)
  const turnOff = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const button = turnOff.current
    return () => {
      if (button === null || button.ownerDocument.activeElement !== button) return
      const article = button.closest("article")
      queueMicrotask(() => {
        const next =
          article?.querySelector<HTMLElement>(":scope > .trust") ??
          article?.querySelector<HTMLElement>(":scope > .runbook-body")
        if (next) lendFocus(next)
      })
    }
  }, [])
  return (
    <div className="instruction-mode">
      <span>
        Instruction mode is on, so Runbooks runs nothing. Each step shows the command for you to
        copy and run.
      </span>
      <Button
        ref={turnOff}
        type="button"
        variant="outline"
        size="sm"
        aria-label="Turn off Instruction mode"
        onClick={() => {
          ignoreHeldKey()
          ignoreRepeatedClicks()
          commands?.now().changeSettings({ instructionMode: false })
        }}
      >
        Turn off
      </Button>
    </div>
  )
}

export function Runbook({
  session,
  document: opened,
  place,
}: {
  readonly session: SessionSummary
  readonly document: DocumentView
  readonly place?: Place | undefined
}) {
  useEffect(() => followStepFocus(globalThis.document), [])
  useEffect(() => followRowPlace(globalThis.document), [])
  const document = useDocument() ?? opened
  const unknown = [...unknownParts(document.tree)]
  const hidden = unknown.reduce((total, [, count]) => total + count, 0)
  const ended = useEnded()
  const instructionMode = useInstructionMode()
  const pages = usePages(document, runbookNameOf(document.title, session.path)?.name, place)
  const sections = sectionsOf(document)
  const places = { find: placesOf(document, sections), sections }
  const article = useReturning({
    session: session.session,
    document,
    sections,
    moves: pages.moves,
    moved: pages.moved,
    unfolded: pages.unfolded,
    place,
  })
  const shownViews = useShownViews()
  const listed = shownSections(sections.list, shownViews, instructionMode)
  usePublished("navigation", navigationOf(pages.moves, pages.pages, document, sections.blocks))
  const progress = useProgress(opened)
  const next = useNext(document, progress)
  const rowsSource = {
    document,
    sections,
    listed,
    steps: progress.steps,
    views: useBlockViews(),
    shownViews,
    chapter: pages.moves?.current ?? 0,
    next: next?._tag === "Step" ? next.step.index : undefined,
    instructionMode,
    waiting: useWaitingBlocks(),
  }
  const rows = contentsRowsOf(rowsSource)
  usePublished("allRows", () => allRowsOf(rowsSource))
  const { here, onMoved } = useHere(article, rows)
  usePublishedBeforePaint("contents", rows === undefined ? undefined : { rows, here, onMoved })
  return (
    <PagesContext value={pages.pages}>
      <article className="runbook markdown-body" ref={article}>
        {pages.bar}
        {ended === undefined ? null : <p className="ended">{ended}</p>}
        {instructionMode ? <InstructionModeBanner /> : null}
        <WatchNotes />
        <TrustPrompt document={document} remote={session.remote === true} />
        <IssuesBar document={document} runbook={session.path} />
        {hidden === 0 ? null : (
          <p className="unknown-parts">
            {`This window can't show ${hidden === 1 ? "1 part" : `${hidden} parts`} of the runbook yet, so it shows their text: ${unknown.map(([label, count]) => `${label} (${count})`).join(", ")}.`}
          </p>
        )}
        <div
          className="runbook-body"
          data-testid="runbook-body"
          style={{ display: "flow-root", overflowY: "clip" }}
        >
          <div style={{ transform: "translate(0)" }}>
            <TrustAsked document={document}>
              <PlacesContext value={places}>
                <RunbookMarkdown
                  document={document}
                  runbook={session.path}
                  session={session.session}
                  page={pages.draw}
                  arrange={pages.arrange}
                  sections={sections.ids}
                />
              </PlacesContext>
            </TrustAsked>
          </div>
        </div>
      </article>
    </PagesContext>
  )
}
