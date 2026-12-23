import { ChevronDown, ChevronLeft, ChevronRight, CircleCheck, List } from "lucide-react"
import { flushSync } from "react-dom"
import {
  type Dispatch,
  type Key,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  countSteps,
  type DocumentView,
  framedBlocksIn,
  markedOneLine,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import { elementOf, frameId, type Pages, type Target } from "./blockLink.tsx"
import { approvalOf, pageOf } from "./byClass.ts"
import { FIND_IGNORE } from "./find/matches.ts"
import { onShowChapter, onShowIntroduction } from "./find/opening.ts"
import { useBlockViews, useInstructionMode, useShownViews } from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { arrangeIntroduction, foldedAround } from "./introduction.tsx"
import { tellJumped } from "./jumps.ts"
import { lendFocus } from "./lendFocus.ts"
import { introductionOf } from "./markdown.tsx"
import type { Place } from "./place.ts"
import { ScriptText } from "./scriptText.tsx"
import { bringIntoView, scrollParent } from "./scrolling.ts"

interface Page {
  readonly index: number
  readonly noun: string
  readonly title: string | undefined
  readonly ids: ReadonlySet<string>
  readonly tree: DocumentView["tree"]
}

function pagesOf(document: Pick<DocumentView, "tree" | "blocks">): ReadonlyArray<Page> {
  return (document.tree.children ?? []).flatMap((node) => {
    const index = node.type === "block" ? node["index"] : undefined
    const block = typeof index === "number" ? document.blocks[index] : undefined
    const page = block === undefined ? undefined : pageOf(block)
    if (block === undefined || page === undefined) return []
    const tree = { type: "root", children: [node] }
    const framed = framedBlocksIn(tree, document.blocks)
    return [
      {
        index: block.index,
        noun: page.noun,
        title: block.title,
        ids: new Set(framed.flatMap((each) => each.id ?? [])),
        tree,
      },
    ]
  })
}

interface Entry {
  readonly noun: string
  readonly name: string
  /** Whether the name is the page's own title. */
  readonly titled: boolean
  readonly done: number
  readonly total: number
  readonly cantRun: number
}

export interface PageMoves {
  readonly noun: string
  readonly names: ReadonlyArray<string>
  readonly current: number
  readonly shown: number
  /** Each page's block, in the order of `names`. */
  readonly indices: ReadonlyArray<number>
  readonly goTo: (page: number) => void
}

const capitalized = (noun: string): string => noun.charAt(0).toUpperCase() + noun.slice(1)

// A later chapter with less than this between the bar and its start opens at the page's top.
const NEAR_TOP = 100

function placeOf(entries: ReadonlyArray<Entry>, number: number): string | undefined {
  const entry = entries[number]
  if (entry === undefined) return undefined
  return `${capitalized(entry.noun)} ${number + 1} of ${entries.length} · ${markedOneLine(entry.name)}`
}

type Move =
  | { readonly _tag: "Page" }
  | { readonly _tag: "Shown"; readonly toStart: boolean }
  | {
      readonly _tag: "Target"
      readonly target: Target
      readonly position: ScrollLogicalPosition
      readonly focus: boolean
    }

interface At {
  readonly page: number
  readonly move?: Move
}

function showIn(
  at: Dispatch<SetStateAction<At>>,
  unfold: () => void,
  to: Target,
  position: ScrollLogicalPosition,
  focus: boolean,
): boolean {
  const target = elementOf(globalThis.document, to)
  if (target === null) return false
  const move: Move = { _tag: "Target", target: to, position, focus }
  const holder = target.closest("[data-runbook-page]")
  if (holder?.hasAttribute("hidden") === true) {
    at({ page: Number(holder.getAttribute("data-runbook-page")), move })
    return true
  }
  if (foldedAround(target) === null) return false
  unfold()
  at(({ page }) => ({ page, move }))
  return true
}

/** Scrolls to where a page opens, and gives what is there to focus. */
function openPage(start: HTMLElement, section: HTMLElement, page: number): HTMLElement {
  const bar = start.previousElementSibling!
  const scroller = scrollParent(section)
  if (scroller !== null) scroller.scrollTop = 0
  const between = () => section.getBoundingClientRect().top - bar.getBoundingClientRect().bottom
  if (page > 0 && between() >= NEAR_TOP) section.scrollIntoView({ block: "start" })
  return page > 0 ? section : start
}

export function usePages(
  document: Pick<DocumentView, "tree" | "blocks" | "title">,
  runbookName: string | undefined,
  place: Place | undefined,
) {
  const pages = pagesOf(document)
  const views = useBlockViews()
  const shownViews = useShownViews()
  const instructionMode = useInstructionMode()
  const [at, setAt] = useState<At>({ page: place?.page ?? 0 })
  const [unfolded, setUnfolded] = useState(place?.introduction === true)
  const [linked] = useState<Pages>(() => ({
    show: (target, position, focus) =>
      showIn(setAt, () => setUnfolded(true), target, position, focus),
  }))
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set())
  const paged = pages.length > 1
  const current = Math.min(at.page, pages.length - 1)

  const requests = [...views.values()].flatMap((view) => {
    const approval = approvalOf(view)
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
        move: { _tag: "Target", target: frameId(last.block), position: "center", focus: false },
      })
  }

  const shownRef = useRef<HTMLDivElement>(null)
  const startRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const { move } = at
    const section = shownRef.current
    if (move === undefined || section === null) return
    if (move._tag === "Target") {
      const target = elementOf(section.ownerDocument, move.target)
      if (target !== null) bringIntoView(target, move.position)
      if (move.focus && target !== null) lendFocus(target)
      return
    }
    const start = startRef.current
    if (start === null) return
    if (move._tag === "Shown") {
      if (move.toStart) openPage(start, section, at.page)
      return
    }
    const landed = openPage(start, section, at.page)
    landed.focus({ preventScroll: true })
    tellJumped(landed)
  }, [at])

  const entries = pages.map((page, number): Entry => {
    const title = (shownViews?.get(page.index)?.title ?? page.title)?.trim()
    const titled = title !== undefined && title !== ""
    return {
      noun: page.noun,
      name: titled ? title : `${capitalized(page.noun)} ${number + 1}`,
      titled,
      ...countSteps(
        { tree: page.tree, blocks: document.blocks },
        views,
        (index) => shownViews?.get(index)?.hidden === true,
        instructionMode,
      ),
    }
  })
  const goTo = (page: number) => {
    ignoreHeldKey()
    setAt({ page, move: { _tag: "Page" } })
  }
  useEffect(
    () =>
      onShowChapter((page, toStart) =>
        flushSync(() => setAt({ page, move: { _tag: "Shown", toStart } })),
      ),
    [],
  )

  useEffect(() => onShowIntroduction(() => flushSync(() => setUnfolded(true))), [])

  const introduction = paged ? introductionOf(document.tree, pages[0]!.index) : undefined
  const arrange =
    introduction &&
    ((parts: ReactNode[]) =>
      arrangeIntroduction(parts, introduction, {
        name: document.title?.trim() ? runbookName : (introduction.title ?? runbookName),
        later: current > 0,
        open: unfolded,
        toggle: () => {
          ignoreHeldKey()
          setUnfolded(!unfolded)
        },
      }))

  const draw = (index: number, frame: ReactNode, key: Key): ReactNode => {
    const number = pages.findIndex((page) => page.index === index)
    if (number === -1) return frame
    const shown = number === current
    return (
      <PageSection
        key={key}
        number={number}
        label={placeOf(entries, number)}
        name={markedOneLine(entries[number]!.name)}
        titled={entries[number]!.titled}
        shown={shown}
        ref={shown ? shownRef : undefined}
      >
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
          indices: pages.map((page) => page.index),
          goTo,
        }
      : undefined

  // Called once Contents has closed: on its way out, its menu can take the focus back.
  const refocus = () => {
    const active = globalThis.document.activeElement
    if (active === null || active === globalThis.document.body)
      (current > 0 ? shownRef : startRef).current?.focus({ preventScroll: true })
  }
  const moved = at.move !== undefined
  const bar = paged ? (
    <>
      <PageBar entries={entries} current={current} goTo={goTo} refocus={refocus} />
      <div
        className="page-start"
        tabIndex={-1}
        role="group"
        aria-label={placeOf(entries, current)}
        ref={startRef}
      />
    </>
  ) : null
  return {
    pages: linked,
    bar,
    draw: paged ? draw : undefined,
    arrange,
    unfolded,
    moves,
    moved,
    onClick,
  }
}

function PageSection({
  number,
  label,
  name,
  titled,
  shown,
  ref,
  children,
}: {
  readonly number: number
  readonly label: string | undefined
  readonly name: string
  readonly titled: boolean
  readonly shown: boolean
  readonly ref: Ref<HTMLDivElement> | undefined
  readonly children: ReactNode
}) {
  return (
    <div
      className="runbook-page"
      data-runbook-page={number}
      data-runbook-name={name}
      data-runbook-titled={titled ? "" : undefined}
      hidden={!shown}
      tabIndex={-1}
      role="group"
      aria-label={label}
      ref={ref}
    >
      {children}
    </div>
  )
}

function PageBar({
  entries,
  current,
  goTo,
  refocus,
}: {
  readonly entries: ReadonlyArray<Entry>
  readonly current: number
  readonly goTo: (page: number) => void
  readonly refocus: () => void
}) {
  const shown = entries[current]
  if (shown === undefined) return null
  const previous = entries[current - 1]
  const next = entries[current + 1]
  const noun = capitalized(shown.noun)
  const back =
    previous === undefined
      ? undefined
      : `Previous ${previous.noun}: ${markedOneLine(previous.name)}`
  const on = next === undefined ? undefined : `Next ${next.noun}: ${markedOneLine(next.name)}`
  return (
    <nav className="page-bar" aria-label={`${noun}s`} {...FIND_IGNORE}>
      <Contents entries={entries} current={current} goTo={goTo} refocus={refocus} />
      <p
        className="page-position"
        onPointerEnter={({ currentTarget }) => {
          const cut = currentTarget.scrollWidth > currentTarget.clientWidth
          currentTarget.title = cut ? markedOneLine(shown.name) : ""
        }}
      >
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
        title={back}
        aria-label={back ?? `Previous ${shown.noun}`}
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
        title={on}
        aria-label={on ?? `Next ${shown.noun}`}
        onClick={() => goTo(current + 1)}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </nav>
  )
}

function Contents({
  entries,
  current,
  goTo,
  refocus,
}: {
  readonly entries: ReadonlyArray<Entry>
  readonly current: number
  readonly goTo: (page: number) => void
  readonly refocus: () => void
}) {
  const chose = useRef(false)
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="page-contents h-8 gap-1.5">
          <List aria-hidden="true" />
          <span className="page-contents-text">Contents</span>
          <ChevronDown
            aria-hidden="true"
            className="page-contents-chevron size-3.5 text-muted-foreground"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="page-contents-menu"
        align="start"
        onCloseAutoFocus={(event) => {
          if (!chose.current) return
          chose.current = false
          event.preventDefault()
          refocus()
        }}
      >
        {entries.map((entry, number) => {
          const done = entry.total > 0 && entry.done === entry.total
          return (
            <DropdownMenuItem
              key={number}
              className="page-contents-item"
              data-done={done ? "" : undefined}
              aria-current={number === current ? "page" : undefined}
              onSelect={() => {
                chose.current = true
                goTo(number)
              }}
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
                <span className="page-steps">
                  {`${entry.done}/${entry.total}`}
                  {entry.cantRun === 0 ? null : (
                    <span className="sr-only">{`, ${entry.cantRun} can't run`}</span>
                  )}
                </span>
              )}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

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
    <nav className="page-links" aria-label={`Previous and next ${shown.noun}`} {...FIND_IGNORE}>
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
