import { CheckIcon, Code, PanelRightClose } from "lucide-react"
import { Effect } from "effect"
import { flushSync } from "react-dom"
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react"
import {
  type EngineClient,
  type GeneratedFiles,
  type GeneratedReview,
  markedOneLine,
  type Repository,
  type ReviewedFile,
  type SessionId,
} from "@runbooks/core/protocol"
import { FIND_IGNORE } from "../find/matches.ts"
import { FollowingContext } from "../following.ts"
import { usePublished } from "../palette/windowCommands.ts"
import { type GeneratedRead, makeGeneratedStore } from "./generatedFiles.ts"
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
import { Counted, RepositoryView, type Tab } from "./repository.tsx"
import { FolderPath } from "./copy.tsx"
import { FileCard, lineId } from "./fileCard.tsx"
import { useUserScrolls } from "./userScrolls.ts"
import { FOLD_CARDS_OVER } from "./changedFiles.tsx"
import { FileTree } from "./fileTree.tsx"
import { colouredFiles } from "./syntax.tsx"
import { filesInTreeOrder, type TreeNode, treeOf } from "./tree.ts"
import { clampWidth, DRAG_THRESHOLD, type Held, keyedWidth, shownWidth } from "./width.ts"

const WIDE = "(width >= 1250px)"

const wideQuery = () => globalThis.window.matchMedia?.(WIDE)

const followWidth = (changed: () => void) => {
  const query = wideQuery()
  query?.addEventListener("change", changed)
  return () => query?.removeEventListener("change", changed)
}

const isWide = () => wideQuery()?.matches ?? true

export const countText = (count: number): string =>
  `${count} ${count === 1 ? "file" : "files"} generated`

export function FilesSplit({
  engine,
  session,
  children,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly children: ReactNode
}) {
  const { live, settings, keepWidth } = useContext(FollowingContext)
  const [store] = useState(() => makeGeneratedStore(engine, session, live))
  useEffect(() => store.start(), [store])
  const read = useSyncExternalStore(store.subscribe, store.get, store.get)
  const [repositoriesStore] = useState(() => makeRepositoriesStore(engine, session, live))
  useEffect(() => repositoriesStore.start(), [repositoriesStore])
  const repositories = useSyncExternalStore(
    repositoriesStore.subscribe,
    repositoriesStore.get,
    repositoriesStore.get,
  )
  const selectWidth = () => settings.get()?.runbookWidth ?? null
  const saved = useSyncExternalStore(settings.subscribe, selectWidth, selectWidth)
  const [held, setHeld] = useState<Held | undefined>(undefined)
  const [chosen, setChosen] = useState<boolean | undefined>(undefined)
  const [narrow, setNarrow] = useState<"runbook" | "files">("runbook")
  const hasFiles = read._tag === "Read" && read.generated.files.length > 0
  const hasRepository = repositories._tag === "Read" && repositories.repositories.length > 0
  const shown = chosen ?? (hasFiles || hasRepository)
  const width = shownWidth(saved, held)
  const wide = useSyncExternalStore(followWidth, isWide, isWide)
  usePublished("files", {
    shown: wide ? shown : narrow === "files",
    toggle: () => {
      if (wide) setChosen(!shown)
      else setNarrow(narrow === "files" ? "runbook" : "files")
    },
    revealRunbook: () => flushSync(() => setNarrow("runbook")),
  })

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
    <div
      className="files-split"
      data-files={shown ? "shown" : "hidden"}
      data-narrow={narrow}
      data-sized={width === null ? undefined : ""}
      style={width === null ? undefined : ({ "--runbook-width": `${width}px` } as CSSProperties)}
    >
      {children}
      <Divider
        width={width}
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
        onHide={() => setChosen(false)}
      />
      <button
        type="button"
        className="files-show"
        title="Show generated files"
        aria-label="Show generated files"
        onClick={() => setChosen(true)}
      >
        <Code aria-hidden />
      </button>
      <div
        className="files-narrow-toggle"
        role="group"
        aria-label="Show the runbook or its files"
        {...FIND_IGNORE}
      >
        <button
          type="button"
          aria-pressed={narrow === "runbook"}
          onClick={() => setNarrow("runbook")}
        >
          Markdown
        </button>
        <button type="button" aria-pressed={narrow === "files"} onClick={() => setNarrow("files")}>
          Code
        </button>
      </div>
    </div>
  )
}

const measured = (divider: HTMLElement) => ({
  pane: divider.previousElementSibling?.getBoundingClientRect().width ?? 0,
  split: divider.parentElement?.clientWidth ?? 0,
})

function Divider({
  width,
  onLive,
  onSave,
}: {
  readonly width: number | null
  readonly onLive: (width: number) => void
  readonly onSave: (width: number | null) => void
}) {
  const [drag, setDrag] = useState<
    | {
        readonly x: number
        readonly pane: number
        readonly split: number
        readonly width?: number
      }
    | undefined
  >(undefined)
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setDrag({ x: event.clientX, ...measured(event.currentTarget) })
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return
    const dx = event.clientX - drag.x
    if (drag.width === undefined && Math.abs(dx) <= DRAG_THRESHOLD) return
    const dragged = clampWidth(drag.pane + dx, drag.split)
    setDrag({ ...drag, width: dragged })
    onLive(dragged)
  }
  const up = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return
    setDrag(undefined)
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    if (drag.width !== undefined) onSave(drag.width)
  }
  // Workaround: under xvfb-run a button-less mouse move drops pointer capture mid-drag, so lostpointercapture doesn't end a drag (seen in e2e on the Linux CI runner).
  const cancel = () => {
    if (drag === undefined) return
    setDrag(undefined)
    if (drag.width !== undefined) onSave(drag.width)
  }
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const { pane, split } = measured(event.currentTarget)
    const next = keyedWidth(event.key, pane, split)
    if (next === undefined) return
    event.preventDefault()
    onSave(next)
  }
  return (
    <div
      className="files-divider"
      role="separator"
      aria-label="Resize the runbook"
      aria-orientation="vertical"
      aria-valuenow={width ?? undefined}
      title="Drag to resize. Double-click to reset."
      tabIndex={0}
      data-dragging={drag === undefined ? undefined : ""}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={cancel}
      onKeyDown={key}
      onDoubleClick={() => onSave(null)}
    />
  )
}

type Context = "repository" | "generated"

export function FilesPanel({
  engine,
  session,
  read,
  onReview,
  repositories,
  onChoose,
  onHide,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly read: GeneratedRead
  readonly onReview: (files: ReadonlyArray<ReviewedFile>) => void
  readonly repositories: RepositoriesRead
  readonly onChoose: (block: Repository["block"]) => void
  readonly onHide: () => void
}) {
  const [chosen, setChosen] = useState<Context | undefined>(undefined)
  const [tab, setTab] = useState<Tab>("all")
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const generated = read._tag === "Read" ? read.generated.files.length : 0
  const changed = read._tag === "Read" && read.generated.files.some(({ review }) => review)
  const repository = repositories._tag === "Read" ? repositories.shown : undefined
  const total = repository?.changes._tag === "Read" ? repository.changes.changes.total : undefined
  const [seenTotal, setSeenTotal] = useState(0)
  if (total !== undefined && total !== seenTotal) {
    setSeenTotal(total)
    if (seenTotal === 0) {
      setTab("changed")
      setChosen("repository")
    }
  }
  const context: Context = generated === 0 ? "repository" : (chosen ?? "repository")
  return (
    <aside className="files-panel" aria-label="Files" ref={setScroller}>
      <header className="files-panel-header">
        <h2>Files</h2>
        <button
          type="button"
          title="Hide files workspace"
          aria-label="Hide files workspace"
          onClick={onHide}
        >
          <PanelRightClose aria-hidden />
        </button>
      </header>
      {repository !== undefined && generated > 0 ? (
        <div className="files-contexts" role="group" aria-label="Files to show">
          <button
            type="button"
            aria-pressed={context === "repository"}
            onClick={() => setChosen("repository")}
          >
            Repository
          </button>
          <button
            type="button"
            aria-pressed={context === "generated"}
            aria-description={changed ? "Files changed since you last reviewed them" : undefined}
            onClick={() => setChosen("generated")}
          >
            <Counted label="Generated files" count={generated} />
            {changed ? (
              <span
                className="files-dot"
                aria-hidden
                title="Files changed since you last reviewed them"
              />
            ) : null}
          </button>
        </div>
      ) : null}
      {repositories._tag === "Failed" ? (
        <p className="files-note" role="alert">
          {repositories.message}
        </p>
      ) : null}
      {context === "repository" && repositories._tag === "Read" && repository !== undefined ? (
        <RepositoryView
          engine={engine}
          session={session}
          repositories={repositories.repositories}
          infos={repositories.infos}
          onChoose={onChoose}
          shown={repository}
          tab={tab}
          onTab={setTab}
        />
      ) : (
        <FilesRead read={read} onReview={onReview} scroller={scroller} />
      )}
    </aside>
  )
}

function FilesRead({
  read,
  onReview,
  scroller,
}: {
  readonly read: GeneratedRead
  readonly onReview: (files: ReadonlyArray<ReviewedFile>) => void
  readonly scroller: HTMLElement | null
}) {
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
          Files generated by blocks and cloned repositories will appear here.
        </p>
      ) : (
        <Generated generated={read.generated} onReview={onReview} scroller={scroller} />
      )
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
  onReview,
  scroller,
}: {
  readonly generated: GeneratedFiles
  readonly onReview: (files: ReadonlyArray<ReviewedFile>) => void
  readonly scroller: HTMLElement | null
}) {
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
    <>
      <section className="files-generated" data-testid="filetree-generated">
        <p className="files-count">
          <span className="files-count-text">{countText(generated.files.length)}</span>
          {marks.size > 0 ? (
            <>
              <span aria-hidden> · </span>
              <span className="files-changed" title="Changed since you last reviewed them">
                {`${marks.size} changed`}
              </span>
              <button
                type="button"
                className="files-dismiss-all"
                title="Mark every file as reviewed: stop highlighting their changes"
                onClick={() => review(Array.from(marks.keys()))}
              >
                <CheckIcon aria-hidden />
                Dismiss all
              </button>
            </>
          ) : null}
        </p>
        {generated.truncated === true ? (
          <p className="files-note">
            {`The folder holds more files: the panel lists the first ${generated.files.length}.`}
          </p>
        ) : null}
        <FolderPath folder={generated.folder} within="session" />
        <FileTree
          label="Generated files"
          nodes={tree}
          open={open}
          selected={selected}
          onPick={pick}
          descriptions={descriptionsOf(marks)}
          badges={badges}
        />
        {order.map((path) => {
          const file = byPath.get(path)
          return file === undefined ? null : (
            <FileCard
              key={path}
              id={cardId(path)}
              file={file}
              colour={coloured.has(path) ? { page: generated } : "plain"}
              fold={{
                folded: folded(path),
                onFold: () => setCards(new Map(cards).set(path, !folded(path))),
              }}
              {...(file.review === undefined
                ? {}
                : { review: file.review, onDismiss: () => review([path]) })}
            />
          )
        })}
      </section>
      {marks.size > 0 ? <div className="files-review-room" aria-hidden /> : null}
    </>
  )
}

const cardId = (path: string) => `generated-file-${markedOneLine(path)}`
