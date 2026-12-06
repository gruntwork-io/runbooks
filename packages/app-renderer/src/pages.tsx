/**
 * The runbook's pages (`DocumentBlock.page`): the page blocks the document
 * places at the top of the runbook, in order, a misconfigured one too. With
 * two or more, the window shows one at a time, as today's app shows its
 * chapters:
 *
 * - Every page stays drawn while hidden, so its blocks keep what they
 *   hold. Content outside every page shows with each, where it is written.
 * - The page shown is the session's: the first when the window opens the
 *   session, and the same one when the session reloads its runbook, or its
 *   last when the runbook has fewer pages.
 * - The page shown starts with a bar that stays at the top as the runbook
 *   scrolls: Contents, a menu of every page with how many of its progress
 *   steps are done (`step.ts`), a mark when all are, that goes to the page
 *   picked; where the person is ("Chapter 2 of 3 · Deploy"); and buttons to the
 *   previous and next pages. It ends with links to the previous and next.
 * - A page is named by its title, as it shows, or by its noun and number
 *   when it has none: an untitled page is misconfigured, and still a page.
 * - A move by the bar, Contents or the links puts focus on the page shown,
 *   and brings its start into view when it is above. The title bar says
 *   where that is among the runbook's steps (`tellJumped`).
 * - A link to a block's frame (`BlockLink`) or to a fragment in a hidden
 *   page, and an agent's request for approval of a block in one, show that
 *   page, then scroll to what they name. A link to a block's frame focuses
 *   it as well, since the page the link was on is hidden now; on the page
 *   shown, only a waiting chip's does. A fragment link and an agent's
 *   request leave focus where it is. A request the window has not seen is
 *   new, one it finds as it reads the session too.
 *
 * They look as today's chapter bar and pager do (ChapterNav.tsx), drawn
 * with today's Button and DropdownMenu (`@runbooks/ui`).
 *
 * The window names no block: its words for a page are its block's noun.
 * The bar and the links are the window's, drawn in the runbook's box, as a
 * block's frame is; Contents is drawn at the end of the page's body, as the
 * window's own, and is not modal, as the form's popover is not.
 */
import { ChevronDown, ChevronLeft, ChevronRight, CircleCheck, List } from "lucide-react"
import {
  type Key,
  type MouseEvent,
  type ReactNode,
  type Ref,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { type DocumentView, markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import { focusFrame, frameId, type Pages } from "./blockLink.tsx"
import { approvalOf, pageOf } from "./byClass.ts"
import { FIND_IGNORE } from "./find/matches.ts"
import { useBlockViews, useInstructionMode, useShownViews } from "./following.ts"
import { tellJumped } from "./jumps.ts"
import { framedBlocksIn } from "./markdown.tsx"
import { ScriptText } from "./scriptText.tsx"
import { progressOf, type Step, stepsAmong } from "./step.ts"

/** A page of the runbook, as the document places it. */
interface Page {
  /** Its block's place in the document. */
  readonly index: number
  readonly noun: string
  /** Its title as written. */
  readonly title: string | undefined
  /** The ids of the blocks framed in it, its own among them. */
  readonly ids: ReadonlySet<string>
  /** Its blocks that are progress steps. */
  readonly steps: ReadonlyArray<Step>
}

/** The runbook's pages, in order. */
function pagesOf(document: Pick<DocumentView, "tree" | "blocks">): ReadonlyArray<Page> {
  return (document.tree.children ?? []).flatMap((node) => {
    const index = node.type === "block" ? node["index"] : undefined
    const block = typeof index === "number" ? document.blocks[index] : undefined
    const page = block === undefined ? undefined : pageOf(block)
    if (block === undefined || page === undefined) return []
    const framed = framedBlocksIn({ type: "root", children: [node] }, document.blocks)
    return [
      {
        index: block.index,
        noun: page.noun,
        title: block.title,
        ids: new Set(framed.flatMap((each) => each.id ?? [])),
        steps: stepsAmong(framed),
      },
    ]
  })
}

/** A page as the bar, Contents and the links show it. */
interface Entry {
  readonly noun: string
  readonly name: string
  readonly done: number
  readonly total: number
}

/**
 * The runbook's pages, for a move to one by its number, as the command
 * palette's Go to page makes (`palette/commands.ts`).
 */
export interface PageMoves {
  /** The page shown's noun, as "chapter". */
  readonly noun: string
  /** Each page's name, as the bar shows it, in order. */
  readonly names: ReadonlyArray<string>
  /** The number of the page shown, from 0. */
  readonly current: number
  /** The place in `DocumentView.blocks` of the page shown's block. */
  readonly shown: number
  /** Shows page `page`, as Contents does. */
  readonly goTo: (page: number) => void
}

/** `noun` as it starts a sentence. */
const capitalized = (noun: string): string => noun.charAt(0).toUpperCase() + noun.slice(1)

/** How the page shown came to show: absent for the first, as the session opened. */
type Move =
  /** By the bar, Contents or a link: focus goes to the page. */
  | { readonly _tag: "Page" }
  /** To show what `id` names: it is scrolled into view, and focused when `focus` is true, else focus stays. */
  | {
      readonly _tag: "Target"
      readonly id: string
      readonly position: ScrollLogicalPosition
      readonly focus: boolean
    }

interface At {
  /** The page shown, as many pages as the runbook had when it was chosen. */
  readonly page: number
  readonly move?: Move
}

/**
 * Shows the hidden page that holds the element `id` names, if one does
 * (`Pages.show`): `at` takes the page shown.
 */
function showIn(
  at: (next: At) => void,
  id: string,
  position: ScrollLogicalPosition,
  focus: boolean,
): boolean {
  const holder = globalThis.document.getElementById(id)?.closest("[data-runbook-page]")
  if (holder == null || !holder.hasAttribute("hidden")) return false
  at({
    page: Number(holder.getAttribute("data-runbook-page")),
    move: { _tag: "Target", id, position, focus },
  })
  return true
}

/**
 * The runbook's pages for the window: `pages`, what a link sees of them,
 * for the page's context; `draw`, for the walk (`Markdown.page`), and
 * `moves`, for the command palette, each absent when the runbook has fewer
 * than two; and `onClick`, for the runbook's box, which shows the page a
 * fragment link goes to.
 */
export function usePages(document: Pick<DocumentView, "tree" | "blocks">) {
  const pages = pagesOf(document)
  const views = useBlockViews()
  const shownViews = useShownViews()
  const instructionMode = useInstructionMode()
  const [at, setAt] = useState<At>({ page: 0 })
  const [linked] = useState<Pages>(() => ({
    show: (id, position, focus) => showIn(setAt, id, position, focus),
  }))
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set())
  const paged = pages.length > 1
  const current = Math.min(at.page, pages.length - 1)

  // An agent's request the window has not seen shows the page of its block: an approval, or
  // the question its run met, which the person's answer approves. Each is seen while it is
  // pending, so a question that went and is asked again shows its page again.
  const requests = [...views.values()].flatMap((view) => {
    const approval = approvalOf(view)
    // Only a task's run asks a question.
    const question = view.class === "task" ? view.question : undefined
    return [
      ...(approval === undefined
        ? []
        : [{ block: view.block, key: `approval ${approval.approval}` }]),
      ...(question?.origin === "agent"
        ? [{ block: view.block, key: `question ${view.block} ${question.subject}` }]
        : []),
    ]
  })
  const pending = new Set(requests.map((request) => request.key))
  const fresh = requests.filter((request) => !asked.has(request.key))
  if (fresh.length > 0 || [...asked].some((key) => !pending.has(key))) setAsked(pending)
  if (fresh.length > 0) {
    const last = fresh.at(-1)
    const page = last === undefined ? -1 : pages.findIndex((each) => each.ids.has(last.block))
    if (paged && last !== undefined && page !== -1 && page !== current)
      setAt({
        page,
        move: { _tag: "Target", id: frameId(last.block), position: "center", focus: false },
      })
  }

  const shownRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const { move } = at
    const section = shownRef.current
    if (move === undefined || section === null) return
    if (move._tag === "Target") {
      const target = section.ownerDocument.getElementById(move.id)
      target?.scrollIntoView({ behavior: "smooth", block: move.position })
      if (move.focus && target !== null) focusFrame(target)
      return
    }
    const scroller = scrollParent(section)
    if (
      scroller !== null &&
      section.getBoundingClientRect().top < scroller.getBoundingClientRect().top
    )
      section.scrollIntoView({ block: "start" })
    section.focus({ preventScroll: true })
    tellJumped(section)
  }, [at])

  const entries = pages.map((page, number): Entry => {
    const title = (shownViews?.get(page.index)?.title ?? page.title)?.trim()
    return {
      noun: page.noun,
      name: title === undefined || title === "" ? `${capitalized(page.noun)} ${number + 1}` : title,
      ...progressOf(page.steps, views, shownViews, instructionMode),
    }
  })
  const goTo = (page: number) => setAt({ page, move: { _tag: "Page" } })

  const draw = (index: number, frame: ReactNode, key: Key): ReactNode => {
    const number = pages.findIndex((page) => page.index === index)
    if (number === -1) return frame
    const shown = number === current
    return (
      <PageSection key={key} number={number} shown={shown} ref={shown ? shownRef : undefined}>
        {shown ? <PageBar entries={entries} current={current} goTo={goTo} /> : null}
        {frame}
        {shown ? <PageLinks entries={entries} current={current} goTo={goTo} /> : null}
      </PageSection>
    )
  }

  const onClick = (event: MouseEvent) => {
    if (!paged || event.defaultPrevented || !(event.target instanceof Element)) return
    const href = event.target.closest("a[href^='#']")?.getAttribute("href")
    if (href == null) return
    let id: string
    try {
      id = decodeURIComponent(href.slice(1))
    } catch {
      return
    }
    if (linked.show(id, "start", false)) event.preventDefault()
  }

  const shown = pages[current]
  const moves: PageMoves | undefined =
    paged && shown !== undefined
      ? {
          noun: shown.noun,
          names: entries.map(({ name }) => name),
          current,
          shown: shown.index,
          goTo,
        }
      : undefined

  return { pages: linked, draw: paged ? draw : undefined, moves, onClick }
}

/** A page: hidden unless it is the one shown, and focused when a move shows it. */
function PageSection({
  number,
  shown,
  ref,
  children,
}: {
  readonly number: number
  readonly shown: boolean
  readonly ref: Ref<HTMLDivElement> | undefined
  readonly children: ReactNode
}) {
  return (
    <div
      className="runbook-page"
      data-runbook-page={number}
      hidden={!shown}
      tabIndex={-1}
      ref={ref}
    >
      {children}
    </div>
  )
}

/** The bar at the start of the page shown: Contents, where the person is, and the previous and next pages. */
function PageBar({
  entries,
  current,
  goTo,
}: {
  readonly entries: ReadonlyArray<Entry>
  readonly current: number
  readonly goTo: (page: number) => void
}) {
  const shown = entries[current]
  if (shown === undefined) return null
  const previous = entries[current - 1]
  const next = entries[current + 1]
  const noun = capitalized(shown.noun)
  return (
    <nav className="page-bar" aria-label={`${noun} bar`} {...FIND_IGNORE}>
      <Contents entries={entries} current={current} goTo={goTo} />
      <p className="page-position">
        <span>{`${noun} ${current + 1} of ${entries.length}`}</span>
        <span aria-hidden="true"> · </span>
        <span className="page-position-name">
          <ScriptText text={shown.name} oneLine />
        </span>
      </p>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="page-step size-8"
        disabled={previous === undefined}
        aria-label={
          previous === undefined
            ? `Previous ${shown.noun}`
            : `Previous ${previous.noun}: ${markedOneLine(previous.name)}`
        }
        onClick={() => goTo(current - 1)}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="page-step size-8"
        disabled={next === undefined}
        aria-label={
          next === undefined
            ? `Next ${shown.noun}`
            : `Next ${next.noun}: ${markedOneLine(next.name)}`
        }
        onClick={() => goTo(current + 1)}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </nav>
  )
}

/** Contents: a menu of every page, with how many of its steps are done, that goes to the one picked. */
function Contents({
  entries,
  current,
  goTo,
}: {
  readonly entries: ReadonlyArray<Entry>
  readonly current: number
  readonly goTo: (page: number) => void
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="page-contents h-8 gap-1.5">
          <List aria-hidden="true" />
          Contents
          <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="page-contents-menu" align="start">
        {entries.map((entry, number) => {
          const done = entry.total > 0 && entry.done === entry.total
          return (
            <DropdownMenuItem
              // The pages are listed in order, so a place names one.
              key={number}
              className="page-contents-item"
              data-done={done ? "" : undefined}
              aria-current={number === current ? "page" : undefined}
              onSelect={() => goTo(number)}
            >
              {done ? (
                <span className="page-done" role="img" aria-label="Done">
                  <CircleCheck aria-hidden="true" />
                </span>
              ) : (
                <span className="page-number">{number + 1}</span>
              )}
              <span className="page-name">
                <ScriptText text={entry.name} oneLine />
              </span>
              {entry.total === 0 ? null : (
                <span className="page-steps">{`${entry.done}/${entry.total}`}</span>
              )}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The links to the previous and next pages, at the end of the page shown. */
function PageLinks({
  entries,
  current,
  goTo,
}: {
  readonly entries: ReadonlyArray<Entry>
  readonly current: number
  readonly goTo: (page: number) => void
}) {
  const shown = entries[current]
  if (shown === undefined) return null
  const previous = entries[current - 1]
  const next = entries[current + 1]
  return (
    <nav className="page-links" aria-label={`${capitalized(shown.noun)} pages`} {...FIND_IGNORE}>
      {previous === undefined ? (
        <span />
      ) : (
        <button type="button" className="page-link" onClick={() => goTo(current - 1)}>
          <span className="page-link-way">
            <ChevronLeft aria-hidden="true" />
            Previous
          </span>
          <span className="page-link-name">
            <ScriptText text={previous.name} oneLine />
          </span>
        </button>
      )}
      {next === undefined ? (
        <span />
      ) : (
        <button
          type="button"
          className="page-link page-link-next"
          onClick={() => goTo(current + 1)}
        >
          <span className="page-link-way">
            Next
            <ChevronRight aria-hidden="true" />
          </span>
          <span className="page-link-name">
            <ScriptText text={next.name} oneLine />
          </span>
        </button>
      )}
    </nav>
  )
}

/** The nearest ancestor of `element` that scrolls vertically. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView
  for (let at = element.parentElement; at !== null; at = at.parentElement) {
    const overflow = view?.getComputedStyle(at).overflowY
    if (overflow === "auto" || overflow === "scroll") return at
  }
  return null
}
