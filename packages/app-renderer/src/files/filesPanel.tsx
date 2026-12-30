import { ArrowLeft, CheckIcon, List, PanelRightClose } from "lucide-react"
import { Effect } from "effect"
import { flushSync } from "react-dom"
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  type DocumentView,
  type EngineClient,
  type GeneratedFiles,
  type GeneratedReview,
  markedOneLine,
  type Repository,
  type ReviewedFile,
  type SessionId,
} from "@runbooks/core/protocol"
import { Announced } from "../announced.tsx"
import { OpensContents } from "../contents/contentsButtons.tsx"
import { ContentsPanel } from "../contents/contentsPanel.tsx"
import { type PanelStands, PanelStandsContext } from "../contents/open.ts"
import { usePanelFocus } from "../contents/panelFocus.ts"
import { rootPages } from "../contents/rows.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import { onCoverRunbook } from "../find/opening.ts"
import { FollowingContext, OpeningContext, useDocument, useEditedFiles } from "../following.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { useKeptAcross } from "../keptHeight.ts"
import { makeStore } from "../store.ts"
import { mediaStore } from "../mediaQuery.ts"
import {
  type PanelChoice,
  type WindowCommands,
  usePublished,
  usePublishedBeforePaint,
  WindowCommandsContext,
} from "../palette/windowCommands.ts"
import { type FilesKept, keepFiles } from "../place.ts"
import { setOpeners } from "@runbooks/ui/openers"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { filesBadge } from "./badge.ts"
import { focusFilesButton, makeOpener, useFocusAcross } from "./focus.ts"
import { afterRead, type FilesPlace, shownBy } from "./opens.ts"
import { countsOf, type GeneratedRead, holdsFiles, makeGeneratedStore } from "./generatedFiles.ts"
import {
  descriptionsOf,
  firstChange,
  foldersHolding,
  lastChange,
  marked,
  reviewedOf,
  scrolledPast,
} from "./review.ts"
import { makeRepositoriesStore, type RepositoriesRead } from "./repositories.ts"
import { Counted, PendingLabel, RepositoryView, type Tab } from "./repository.tsx"
import { KeptCards, KeptTree, PendingTab, useKeptCountWithin, useKeptWithin } from "./pending.tsx"
import {
  KeptCountContext,
  makePendingStore,
  PendingContext,
  WaitingContext,
} from "./pendingStore.ts"
import { type BlockId, type PendingGroup, summaryOf, within } from "./pendingText.ts"
import {
  FilesRevealContext,
  keptGroupId,
  makeRevealStore,
  pendingGroupId,
  type Reveal,
} from "./reveal.ts"
import { FolderPath } from "./copy.tsx"
import { FileCard, lineId } from "./fileCard.tsx"
import { useUserScrolls } from "./userScrolls.ts"
import { FOLD_CARDS_OVER } from "./changedFiles.tsx"
import { FileTree } from "./fileTree.tsx"
import { colouredFiles } from "./syntax.tsx"
import { filesInTreeOrder, type TreeNode, treeOf } from "./tree.ts"
import { Divider } from "./divider.tsx"
import { TreeLayoutContext, TreeSplit, useTreeLayout } from "./treeSplit.tsx"
import { clampWidth, type Held, keyedWidth, shownWidth } from "./width.ts"

const WIDE = mediaStore("(width >= 1250px)", true)

const ROOMY = mediaStore("(width >= 1600px)", false)

const NEVER = () => () => {}

const NO_CHOICE: PanelChoice = {}

const SOME_UNREVIEWED = "Some files aren't reviewed"

export const countText = (count: number): string =>
  `${count} ${count === 1 ? "file" : "files"} generated`

const keptText = (count: number): string =>
  `${count} kept as you changed ${count === 1 ? "it" : "them"}`

// While Files covers the runbook the contents mark the row read last, so it is read before.
const readHere = (commands: WindowCommands | undefined) =>
  void commands?.published.get().contents?.here()

/** Find draws the header's Contents anew, so what opened from it goes back to the heading. */
function useHeadingAsOpener(headingRef: RefObject<HTMLHeadingElement | null>) {
  const headerRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const heading = headingRef.current
    if (headerRef.current !== null && heading !== null)
      setOpeners(headerRef.current, () => [heading])
  }, [headingRef])
  return headerRef
}

function ContentsOverFiles() {
  return (
    <OpensContents place="files">
      <button type="button" className="files-contents" {...FIND_IGNORE}>
        <List aria-hidden />
        Contents
      </button>
    </OpensContents>
  )
}

export function FilesSplit({
  engine,
  session,
  document: opened,
  kept,
  children,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly document: Pick<DocumentView, "tree" | "blocks">
  /** What a reload of the window left. A session that has it isn't opening. */
  readonly kept?: FilesKept | undefined
  readonly children: ReactNode
}) {
  const { live, settings, keepWidth, nextFiles } = useContext(FollowingContext)
  const opening = useContext(OpeningContext)
  const [store] = useState(() => makeGeneratedStore(engine, session, live))
  useEffect(() => store.start(), [store])
  const read = useSyncExternalStore(store.subscribe, store.get, store.get)
  const [pendingStore] = useState(() => makePendingStore(live, nextFiles))
  useEffect(() => pendingStore.start(), [pendingStore])
  const pending = useSyncExternalStore(pendingStore.subscribe, pendingStore.get, pendingStore.get)
  const keptCounts = useSyncExternalStore(
    pendingStore.kept.subscribe,
    pendingStore.kept.get,
    pendingStore.kept.get,
  )
  const [repositoriesStore] = useState(() => makeRepositoriesStore(engine, session, live))
  useEffect(() => repositoriesStore.start(), [repositoriesStore])
  const [opener] = useState(makeOpener)
  const commands = useContext(WindowCommandsContext)
  const [reveals] = useState(() =>
    makeRevealStore(() => {
      readHere(commands)
      opener.keep()
      repositoriesStore.refresh()
    }),
  )
  const heldGroups = useSyncExternalStore(
    pendingStore.held.subscribe,
    pendingStore.held.get,
    pendingStore.held.get,
  )
  const waiting = summaryOf(heldGroups, useEditedFiles())
  const waits = waiting.count > 0
  const repositories = useSyncExternalStore(
    repositoriesStore.subscribe,
    repositoriesStore.get,
    repositoriesStore.get,
  )
  const selectWidth = () => settings.get()?.runbookWidth ?? null
  const saved = useSyncExternalStore(settings.subscribe, selectWidth, selectWidth)
  const [held, setHeld] = useState<Held | undefined>(undefined)
  const [stored, setPlace] = useState<FilesPlace>(() => kept ?? { open: undefined, opens: "held" })
  const [narrow, setNarrow] = useState<"runbook" | "files">(kept?.narrow ?? "runbook")
  const hasFiles = holdsFiles(read)
  const hasRepository = repositories._tag === "Read" && repositories.repositories.length > 0
  const width = shownWidth(saved, held)
  const wide = useSyncExternalStore(WIDE.subscribe, WIDE.get, WIDE.get)
  const roomy = useSyncExternalStore(ROOMY.subscribe, ROOMY.get, ROOMY.get)
  const holds = hasFiles || hasRepository
  const answered = read._tag === "Read" && repositories._tag === "Read"
  const [first] = useState(() => makeStore<"opening" | undefined>(undefined))
  const opens = useSyncExternalStore(first.subscribe, first.get, first.get)
  const based: FilesPlace =
    stored.opens === "held" && opens !== undefined ? { ...stored, opens } : stored
  const place = afterRead(based, { holds, answered, wide })
  if (place !== stored) setPlace(place)
  const shown = shownBy(place, holds)
  const setOpen = (open: boolean) => setPlace((now) => ({ ...now, open }))

  const runbook = useDocument() ?? opened
  const kind = rootPages(runbook).length > 1 ? "contentsWithChapters" : "contentsWithoutChapters"
  const selectSaved = () => settings.get()?.[kind]
  const savedWanted = useSyncExternalStore(settings.subscribe, selectSaved, selectSaved)
  const selectChoice = () => commands?.contentsChoice.get() ?? NO_CHOICE
  const choice = useSyncExternalStore(
    commands?.contentsChoice.subscribe ?? NEVER,
    selectChoice,
    selectChoice,
  )
  const wanted = choice[kind] ?? savedWanted ?? false
  const selectListed = () => commands?.published.get().contents !== undefined
  const listed = useSyncExternalStore(
    commands?.published.subscribe ?? NEVER,
    selectListed,
    selectListed,
  )
  const fits = roomy || (wide && !shown)
  const beside = listed && wanted && fits
  const [overAsked, setOver] = useState(false)
  const over = overAsked && listed && !fits
  if (overAsked && !over) setOver(false)
  const stands: PanelStands = beside ? "beside" : over ? "over" : "away"

  // What stands in the page has published its contents by the time this runs.
  const decide = useEffectEvent(() => {
    const has = commands?.published.get().contents !== undefined
    if (kept === undefined && has && wanted && !ROOMY.get()) first.set("opening")
  })
  useLayoutEffect(() => decide(), [])
  const leaving = useEffectEvent(() => keepFiles({ session, ...place, narrow, over }))
  useEffect(() => {
    const leave = () => leaving()
    window.addEventListener("pagehide", leave)
    return () => window.removeEventListener("pagehide", leave)
  }, [])

  // useSyncExternalStore subscribes after a picture, so it misses what was published in this commit.
  // As a ref, this setter draws again before the picture.
  const [, drawWithPublished] = useState<HTMLDivElement | null>(null)

  const split = useRef<HTMLDivElement>(null)
  // Over the runbook the panel is there for one look, so the choice stays as it was.
  const drawPanel = (open: boolean) => {
    opening.ask()
    if (open ? !fits : over) setOver(open)
    else commands?.chooseContents({ [kind]: open })
  }
  const panelFocus = usePanelFocus(commands, stands, drawPanel)
  const reopen = useEffectEvent(() => {
    const has = commands?.published.get().contents !== undefined
    if (kept?.over === true && !fits && has) panelFocus.open("press")
  })
  // Not from the effect itself: opening draws with flushSync.
  useLayoutEffect(() => queueMicrotask(() => reopen()), [])
  useFocusAcross(wide)
  useKeptAcross(
    split,
    { files: shown ? "shown" : "hidden", contents: beside ? "shown" : "hidden" },
    wide,
  )
  usePublishedBeforePaint(
    "contentsPanel",
    listed ? { stands, open: panelFocus.open, close: panelFocus.close } : undefined,
  )
  const request = useSyncExternalStore(reveals.subscribe, reveals.get, reveals.get)
  const [revealed, setRevealed] = useState<Reveal | undefined>(undefined)
  if (request !== undefined && request !== revealed) {
    setRevealed(request)
    if (wide) setOpen(true)
    else setNarrow("files")
  }
  const visible = wide ? shown : narrow === "files"
  useEffect(() => {
    if (!visible) reveals.drop()
  }, [visible, reveals])
  const heading = useRef<HTMLHeadingElement>(null)
  // A step's link covers the runbook it stands in, so the heading takes its focus.
  useEffect(() => {
    if (revealed === undefined || WIDE.get()) return
    ignoreHeldKey()
    heading.current?.focus({ preventScroll: true })
  }, [revealed])

  const hide = () => {
    ignoreHeldKey()
    const panel = split.current?.querySelector(":scope > .files-panel")
    const focusInPanel = panel?.contains(document.activeElement) === true
    flushSync(() => (wide ? setOpen(false) : setNarrow("runbook")))
    if (!wide) opener.giveBack()
    else if (focusInPanel) focusFilesButton()
  }
  const [presses, setPresses] = useState(0)
  const press = () => {
    ignoreRepeatedClicks()
    if (visible) return hide()
    ignoreHeldKey()
    opener.forget()
    reveals.drop()
    readHere(commands)
    flushSync(() => {
      setPresses(presses + 1)
      if (wide) setOpen(true)
      else setNarrow("files")
    })
    if (!wide) heading.current?.focus({ preventScroll: true })
  }
  usePublished("files", {
    shown: visible,
    press,
    badge: filesBadge(waiting, countsOf(read)),
    revealRunbook: () =>
      flushSync(() => {
        opening.ask()
        setNarrow("runbook")
      }),
  })

  useEffect(
    () =>
      onCoverRunbook((covered) => {
        if (covered) readHere(commands)
        flushSync(() => setNarrow(covered ? "files" : "runbook"))
      }),
    [commands],
  )

  const save = (next: number | null) => {
    const asked: Held = { _tag: "Asked", width: next }
    setHeld(asked)
    Effect.runFork(
      Effect.ensuring(
        keepWidth(next),
        Effect.sync(() => setHeld((now) => (now === asked ? undefined : now))),
      ),
    )
  }

  return (
    <WaitingContext value={pendingStore.waiting}>
      <PendingContext value={pending}>
        <KeptCountContext value={keptCounts}>
          <FilesRevealContext value={reveals}>
            <div
              ref={drawWithPublished}
              className="app-columns"
              data-testid="app-columns"
              data-contents={beside ? "shown" : "hidden"}
              data-listed={listed ? "" : undefined}
            >
              {stands !== "away" && commands !== undefined ? (
                <ContentsPanel
                  commands={commands}
                  over={over}
                  onHide={() => panelFocus.close("press")}
                  onGoneWithFocus={panelFocus.goneWithFocus}
                />
              ) : null}
              <div
                ref={split}
                className="files-split"
                data-testid="files-split"
                data-files={shown ? "shown" : "hidden"}
                data-narrow={narrow}
                data-sized={width === null ? undefined : ""}
                style={
                  width === null
                    ? undefined
                    : ({ "--runbook-width": `${width}px` } as CSSProperties)
                }
              >
                <PanelStandsContext value={listed ? stands : undefined}>
                  {children}
                </PanelStandsContext>
                <Divider
                  className="files-divider"
                  label="Resize the runbook"
                  title="Drag to resize. Double-click to reset."
                  width={width}
                  clamp={clampWidth}
                  keyed={keyedWidth}
                  onLive={(next) => setHeld({ _tag: "Dragged", width: next })}
                  onSave={save}
                />
                <FilesPanel
                  engine={engine}
                  session={session}
                  read={read}
                  onReview={store.review}
                  repositories={repositories}
                  onChoose={repositoriesStore.choose}
                  onHide={hide}
                  presses={presses}
                  waits={waits}
                  wide={wide}
                  contents={listed && !wide && visible}
                  headingRef={heading}
                />
              </div>
            </div>
          </FilesRevealContext>
        </KeptCountContext>
      </PendingContext>
    </WaitingContext>
  )
}

type Context = "repository" | "generated"

type Place =
  | { readonly _tag: "Repository"; readonly block: Repository["block"] }
  | { readonly _tag: "Generated" }
  | { readonly _tag: "Gone" }

interface Asked {
  readonly request: Reveal
  readonly before: RepositoriesRead
  readonly found?: { readonly place: Place | undefined }
}

const tabOf = (request: Reveal): Tab => (request.tab === "pending" ? "pending" : "changed")

function placeOf(
  path: string | undefined,
  repositories: RepositoriesRead,
  read: GeneratedRead,
  had: ReadonlyArray<string>,
): Place | undefined {
  if (path === undefined) return undefined
  const places: ReadonlyArray<{ readonly folder: string; readonly place: Place }> = [
    ...(repositories._tag === "Read"
      ? repositories.repositories.map(({ folder, block }) => ({
          folder,
          place: { _tag: "Repository", block } as const,
        }))
      : []),
    ...(read._tag === "Read"
      ? [{ folder: read.generated.folder, place: { _tag: "Generated" } as const }]
      : []),
    ...(repositories._tag === "Read"
      ? had.map((folder) => ({ folder, place: { _tag: "Gone" } as const }))
      : []),
  ]
  let deepest: (typeof places)[number] | undefined
  for (const one of places) {
    if (within(one.folder, path) === undefined) continue
    if (deepest === undefined || within(deepest.folder, one.folder)) deepest = one
  }
  return deepest?.place
}

const waitingFolder = (pending: ReadonlyArray<PendingGroup>, block: BlockId) =>
  pending.find((group) => group.block === block)?.next.folder

function useListedFolders(repositories: RepositoriesRead) {
  const [had, setHad] = useState<ReadonlyArray<string>>([])
  const [last, setLast] = useState<ReadonlyArray<string> | undefined>(undefined)
  if (repositories._tag !== "Read") return { had, arrived: false }
  const listed = repositories.repositories.map(({ folder }) => folder)
  const arrived = last !== undefined && !listed.every((folder) => last.includes(folder))
  if (arrived || last?.length !== listed.length) setLast(listed)
  if (!listed.every((folder) => had.includes(folder)))
    setHad(Array.from(new Set([...had, ...listed])))
  return { had, arrived }
}

const GONE = "That repository is no longer there."

function GoneNote() {
  return (
    <>
      <p className="files-note">{GONE}</p>
      <Announced>{GONE}</Announced>
    </>
  )
}

export function FilesPanel({
  engine,
  session,
  read,
  onReview,
  repositories,
  onChoose,
  onHide,
  presses,
  waits,
  wide,
  contents,
  headingRef,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly read: GeneratedRead
  readonly onReview: (files: ReadonlyArray<ReviewedFile>) => void
  readonly repositories: RepositoriesRead
  readonly onChoose: (block: Repository["block"]) => void
  readonly onHide: () => void
  /** How often the button or the command has asked for Files. */
  readonly presses: number
  readonly waits: boolean
  readonly wide: boolean
  readonly contents: boolean
  readonly headingRef: RefObject<HTMLHeadingElement | null>
}) {
  const [chosen, setChosen] = useState<Context | undefined>(undefined)
  const [tab, setTab] = useState<Tab>("all")
  const headerRef = useHeadingAsOpener(headingRef)
  const layout = useTreeLayout()
  const generated = read._tag === "Read" ? read.generated.files.length : 0
  const changed = read._tag === "Read" && read.generated.files.some(({ review }) => review)
  const repository = repositories._tag === "Read" ? repositories.shown : undefined
  const total = repository?.changes._tag === "Read" ? repository.changes.changes.total : undefined
  const [seenTotal, setSeenTotal] = useState(0)
  if (total !== undefined && total !== seenTotal) {
    setSeenTotal(total)
    if (seenTotal === 0 && !(tab === "pending" && waits)) {
      setTab("changed")
      setChosen("repository")
    }
  }
  const [seenPresses, setSeenPresses] = useState(presses)
  if (presses !== seenPresses) {
    setSeenPresses(presses)
    if (waits) setTab("pending")
    else if (tab === "pending") {
      setTab("all")
      setChosen(holdsFiles(read) ? "generated" : "repository")
    }
  }
  const pending = useContext(PendingContext)
  const reveals = useContext(FilesRevealContext)
  const request = useSyncExternalStore(reveals.subscribe, reveals.get, reveals.get)
  const [asked, setAsked] = useState<Asked | undefined>(undefined)
  const roots = [
    ...(repositories._tag === "Read" ? repositories.repositories.map(({ folder }) => folder) : []),
    ...(read._tag === "Read" ? [read.generated.folder] : []),
  ]
  const answered = read._tag !== "Reading" && repositories._tag !== "Reading"
  const { had, arrived } = useListedFolders(repositories)
  if (arrived && !holdsFiles(read)) setChosen(undefined)
  const folder = request && waitingFolder(pending, request.block)
  const path = folder ?? request?.file
  const place = placeOf(path, repositories, read, had)
  const readSince =
    request !== undefined && asked?.request === request && repositories !== asked.before
  const gone = readSince && answered && request.tab === "changed" && place?._tag === "Gone"
  if (request !== undefined && request !== asked?.request) {
    setAsked({ request, before: repositories })
    setTab(tabOf(request))
  } else if (request !== undefined && asked?.found === undefined && answered && !gone) {
    const at = place?._tag === "Gone" ? undefined : place
    if (path === undefined || at !== undefined || readSince) {
      setAsked({ request, before: repositories, found: { place: at } })
      const toGenerated =
        at === undefined
          ? (folder !== undefined || repository === undefined) && holdsFiles(read)
          : at._tag === "Generated"
      setChosen(toGenerated ? "generated" : "repository")
      setTab(tabOf(request))
    }
  }
  const found = asked?.request === request ? asked?.found : undefined
  useEffect(() => {
    if (request === undefined || found === undefined) return
    if (found.place?._tag === "Repository") onChoose(found.place.block)
    document
      .getElementById(
        request.tab === "pending" ? pendingGroupId(request.block) : keptGroupId(request.block),
      )
      ?.scrollIntoView({ block: "start" })
    reveals.drop()
  }, [request, found, onChoose, reveals])
  const context: Context = chosen ?? "repository"
  const inRepositoryView =
    !gone && context === "repository" && repositories._tag === "Read" && repository !== undefined
  const onPending = tab === "pending" && repositories._tag !== "Reading"
  const listed =
    read._tag === "Read" && read.generated.files.length > 0 ? read.generated : undefined
  const drawsList = !inRepositoryView && !onPending && !gone && listed !== undefined
  const [lastMounted, setLastMounted] = useState<GeneratedFiles | undefined>(undefined)
  const switchedAway =
    onPending || (inRepositoryView && (holdsFiles(read) || chosen === "repository"))
  const mounted = switchedAway ? undefined : drawsList ? listed : lastMounted
  if (mounted !== lastMounted) setLastMounted(mounted)
  return (
    <TreeLayoutContext value={layout}>
      <aside
        className="files-panel"
        aria-label="Files"
        // A real click can redraw between capture and bubble, and unmount the button pressed.
        onClickCapture={gone ? undefined : reveals.drop}
        onClick={
          gone
            ? ({ target }) => {
                if (target instanceof Element && target.closest("button")) reveals.drop()
              }
            : undefined
        }
        onChangeCapture={reveals.drop}
      >
        <header ref={headerRef} className="files-panel-header">
          {wide ? null : (
            <button
              type="button"
              className="files-back"
              onClick={() => {
                ignoreRepeatedClicks()
                onHide()
              }}
              {...FIND_IGNORE}
            >
              <ArrowLeft aria-hidden />
              Back to runbook
            </button>
          )}
          {contents ? <ContentsOverFiles /> : null}
          <h2 ref={headingRef} tabIndex={-1}>
            Files
          </h2>
          {wide ? (
            <button type="button" title="Hide files" aria-label="Hide files" onClick={onHide}>
              <PanelRightClose aria-hidden />
            </button>
          ) : null}
        </header>
        {repository !== undefined && (holdsFiles(read) || context === "generated" || gone) ? (
          <div className="files-contexts" role="group" aria-label="Files to show">
            <button
              type="button"
              aria-pressed={context === "repository" && !gone}
              onClick={() => setChosen("repository")}
            >
              Repository
            </button>
            <button
              type="button"
              aria-pressed={context === "generated" && !gone}
              aria-description={changed ? SOME_UNREVIEWED : undefined}
              onClick={() => setChosen("generated")}
            >
              <Counted label="Generated files" count={generated} />
              {changed ? <span className="files-dot" aria-hidden title={SOME_UNREVIEWED} /> : null}
            </button>
          </div>
        ) : null}
        {repositories._tag === "Failed" ? (
          <p className="files-note" role="alert">
            {repositories.message}
          </p>
        ) : null}
        {inRepositoryView ? (
          <RepositoryView
            engine={engine}
            session={session}
            repositories={repositories.repositories}
            infos={repositories.infos}
            onChoose={onChoose}
            shown={repository}
            tab={tab}
            onTab={setTab}
            roots={roots}
          />
        ) : (
          <>
            {repositories._tag === "Reading" ? null : (
              <div className="files-tabs" role="group" aria-label="Generated files">
                <button
                  type="button"
                  aria-pressed={tab !== "pending" && !gone}
                  onClick={() => {
                    setTab("all")
                    if (gone) setChosen("generated")
                  }}
                >
                  Generated files
                </button>
                <button
                  type="button"
                  aria-pressed={tab === "pending"}
                  onClick={() => setTab("pending")}
                >
                  <PendingLabel />
                </button>
              </div>
            )}
            {onPending ? (
              <PendingTab roots={roots} />
            ) : gone ? (
              <GoneNote />
            ) : (
              <FilesNote read={read} />
            )}
          </>
        )}
        {mounted === undefined ? null : (
          <Generated generated={mounted} hidden={!drawsList} onReview={onReview} />
        )}
      </aside>
    </TreeLayoutContext>
  )
}

function FilesNote({ read }: { readonly read: GeneratedRead }) {
  switch (read._tag) {
    case "Reading":
      return <p className="files-note">Reading the generated files.</p>
    case "Failed":
      return (
        <p className="files-note" role="alert">
          {read.message}
        </p>
      )
    case "Read":
      return read.generated.files.length === 0 ? (
        <p className="files-note">
          No files. Files that steps make, and repositories they clone, show here.
        </p>
      ) : null
    default: {
      const unhandled: never = read
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function Mark({ review }: { readonly review: GeneratedReview | undefined }) {
  return review === undefined ? (
    <i className="files-dot" aria-hidden />
  ) : (
    <i className="files-mark" data-change={review._tag} aria-hidden>
      {review._tag === "Added" ? "A" : "M"}
    </i>
  )
}

function Generated({
  generated,
  hidden,
  onReview,
}: {
  readonly generated: GeneratedFiles
  readonly hidden: boolean
  readonly onReview: (files: ReadonlyArray<ReviewedFile>) => void
}) {
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const kept = useKeptWithin(generated.folder)
  const keptCount = useKeptCountWithin(generated.folder)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [cards, setCards] = useState<ReadonlyMap<string, boolean>>(new Map())
  const folded = (path: string) => cards.get(path) ?? generated.files.length > FOLD_CARDS_OVER
  const tree = treeOf(generated.files.map(({ path }) => path))
  const byPath = new Map(generated.files.map((file) => [file.path, file]))
  const order = filesInTreeOrder(tree)
  const coloured = colouredFiles(
    order.flatMap((path) => {
      const content = byPath.get(path)?.content
      return content?._tag === "Text" && !folded(path) ? [{ path, text: content.text }] : []
    }),
  )
  const marks = marked(generated.files)
  const badges = new Map([
    ...Array.from(
      foldersHolding(marks.keys()),
      (folder) => [folder, <Mark key={folder} review={undefined} />] as const,
    ),
    ...Array.from(marks, ([path, review]) => [path, <Mark key={path} review={review} />] as const),
  ])
  const review = (paths: ReadonlyArray<string>) =>
    onReview(
      paths.flatMap((path) => {
        const file = byPath.get(path)
        return file?.review === undefined ? [] : [reviewedOf(file)]
      }),
    )
  const dismiss = (paths: ReadonlyArray<string>) => {
    ignoreRepeatedClicks()
    review(paths)
  }
  useUserScrolls(scroller, (scroll) => {
    if (scroller === null || marks.size === 0) return
    const top = scroller.getBoundingClientRect().top - scroller.scrollTop
    const ends = new Map<string, number>()
    for (const [path, mark] of marks) {
      if (folded(path)) continue
      const card = document.getElementById(cardId(path))
      if (card === null) continue
      const last = lastChange(mark)
      const end =
        (last === undefined ? null : document.getElementById(lineId(cardId(path), last))) ?? card
      ends.set(path, end.getBoundingClientRect().bottom - top)
    }
    const past = scrolledPast(ends, scroll)
    if (past.length > 0) review(past)
  })
  const toggle = (path: string) => {
    const next = new Set(open)
    if (!next.delete(path)) next.add(path)
    setOpen(next)
  }
  const pick = (node: TreeNode) => {
    if (node._tag === "Folder") return toggle(node.path)
    if (selected !== undefined && selected !== node.path) review([selected])
    setSelected(node.path)
    if (folded(node.path)) flushSync(() => setCards(new Map(cards).set(node.path, false)))
    const first = firstChange(marks.get(node.path))
    const to =
      (first === undefined ? null : document.getElementById(lineId(cardId(node.path), first))) ??
      document.getElementById(cardId(node.path))
    to?.scrollIntoView({ block: "start" })
  }
  return (
    <section
      className="files-generated files-with-tree"
      data-testid="filetree-generated"
      hidden={hidden}
    >
      <p className="files-count">
        <span className="files-count-text">{countText(generated.files.length)}</span>
        {keptCount > 0 ? (
          <>
            <span aria-hidden> · </span>
            <span className="files-kept-count">{keptText(keptCount)}</span>
          </>
        ) : null}
        {marks.size > 0 ? (
          <>
            <span aria-hidden> · </span>
            <span className="files-unreviewed" title="New or changed since you last reviewed them">
              {`${marks.size} not reviewed`}
            </span>
            <button
              type="button"
              className="files-dismiss-all"
              title="Stops highlighting these changes. Files stay as they are."
              onClick={() => dismiss(Array.from(marks.keys()))}
            >
              <CheckIcon aria-hidden />
              Mark all as reviewed
            </button>
          </>
        ) : null}
      </p>
      {generated.truncated === true ? (
        <p className="files-note">
          {`Showing the first ${generated.files.length} files. Open the folder to see the rest.`}
        </p>
      ) : null}
      <FolderPath folder={generated.folder} text="Generated files folder" />
      <TreeSplit
        heading="Generated files"
        scrollRef={setScroller}
        tree={
          <>
            <FileTree
              label="Generated files"
              nodes={tree}
              open={open}
              selected={selected}
              onPick={pick}
              descriptions={descriptionsOf(marks)}
              badges={badges}
            />
            {kept.length === 0 ? null : (
              <KeptTree kept={kept} selected={selected} onSelect={setSelected} />
            )}
          </>
        }
      >
        {order.map((path) => {
          const file = byPath.get(path)
          return file === undefined ? null : (
            <FileCard
              key={path}
              id={cardId(path)}
              file={file}
              copies={{ folder: generated.folder }}
              colour={coloured.has(path) ? { page: generated } : "plain"}
              fold={{
                folded: folded(path),
                onFold: () => setCards(new Map(cards).set(path, !folded(path))),
              }}
              {...(file.review === undefined
                ? {}
                : { review: file.review, onDismiss: () => dismiss([path]) })}
            />
          )
        })}
        {kept.length === 0 ? null : <KeptCards kept={kept} />}
        {marks.size > 0 ? (
          <div className="files-review-room" data-testid="files-review-room" aria-hidden />
        ) : null}
      </TreeSplit>
    </section>
  )
}

const cardId = (path: string) => `generated-file-${markedOneLine(path)}`
