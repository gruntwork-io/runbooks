/**
 * The Files panel beside the runbook, and the divider between them, as
 * today's (web/src/components/layout/, web/src/components/artifacts/):
 *
 * - From 1250px wide the panel stands beside the runbook's pane. It starts
 *   hidden and shows itself once the session has generated files, until
 *   the person hides it ("Hide files workspace"); "Show generated files"
 *   brings it back. Narrower, a toggle shows the runbook ("Markdown") or
 *   the panel ("Code") (app.css).
 * - The divider drags the runbook's width, an arrow key moves it 16px, a
 *   click leaves it, and a double-click gives the layout's width back. The
 *   width is the engine's `Settings.runbookWidth`: the window keeps none.
 * - The panel shows the session's generated folder as the engine reads it
 *   (`GetGeneratedFiles`): its path, which a button copies, a tree of its
 *   files, folders collapsed at first, and each file's text.
 * - Once a block registers a repository (`GetRepositories`), the panel
 *   shows itself as for files, and switches to the Repository context
 *   (repository.tsx): its All files tab first, and its Changed files
 *   (`GetRepositoryChanges`) once changes appear in it. With generated
 *   files too, "Repository" and "Generated files N" switch between the
 *   two.
 */
import { PanelRightClose, PanelRightOpen } from "lucide-react"
import { Effect } from "effect"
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
import type { EngineClient, GeneratedFiles, Repository, SessionId } from "@runbooks/core/protocol"
import { FollowingContext } from "../following.ts"
import { type GeneratedRead, makeGeneratedStore } from "./generatedFiles.ts"
import { makeRepositoriesStore, type RepositoriesRead } from "./repositories.ts"
import { Counted, RepositoryView, type Tab } from "./repository.tsx"
import { FolderPath } from "./copy.tsx"
import { FileCard } from "./fileCard.tsx"
import { FileTree } from "./fileTree.tsx"
import { filesInTreeOrder, type TreeNode, treeOf } from "./tree.ts"
import { clampWidth, type Held, keyedWidth, shownWidth } from "./width.ts"

/** "1 file generated", "3 files generated". */
export const countText = (count: number): string =>
  `${count} ${count === 1 ? "file" : "files"} generated`

/**
 * The runbook's pane, `children`, with the Files panel beside it, for the
 * session `session` the engine follows.
 */
export function FilesSplit({
  engine,
  session,
  children,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  /** The runbook's pane: the window's scroller, `.app-main`. */
  readonly children: ReactNode
}) {
  const { live, settings } = useContext(FollowingContext)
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
  // Undefined until the person shows or hides the panel: then it shows itself once there are files or a repository.
  const [chosen, setChosen] = useState<boolean | undefined>(undefined)
  const [narrow, setNarrow] = useState<"runbook" | "files">("runbook")
  const hasFiles = read._tag === "Read" && read.generated.files.length > 0
  const hasRepository = repositories._tag === "Read" && repositories.repositories.length > 0
  const shown = chosen ?? (hasFiles || hasRepository)
  const width = shownWidth(saved, held)

  const save = (next: number | null) => {
    const basis = saved
    setHeld({ width: next, basis })
    Effect.runFork(
      engine.ChangeSettings({ changes: { runbookWidth: next } }).pipe(
        Effect.flatMap((result) =>
          // Refused, as a setting that can't be saved: the width goes back to the settings'.
          result._tag === "Changed" ? Effect.void : Effect.sync(() => setHeld(undefined)),
        ),
        Effect.catchCause(() => Effect.sync(() => setHeld(undefined))),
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
        onLive={(next) => setHeld({ width: next, basis: saved })}
        onSave={save}
      />
      <FilesPanel
        engine={engine}
        session={session}
        read={read}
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
        <PanelRightOpen aria-hidden />
      </button>
      <div className="files-narrow-toggle" role="group" aria-label="Show the runbook or its files">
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

/** The pane's width and the split's, from the divider's siblings, as a drag or key starts from them. */
const measured = (divider: HTMLElement) => ({
  pane: divider.previousElementSibling?.getBoundingClientRect().width ?? 0,
  split: divider.parentElement?.clientWidth ?? 0,
})

/**
 * The divider. `onLive` shows a width as it is dragged, `onSave` asks the
 * engine to keep one (null: the layout's own).
 */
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
        /** The width dragged to: absent until the pointer moves. */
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
    if (event.clientX === drag.x && drag.width === undefined) return
    const dragged = clampWidth(drag.pane + event.clientX - drag.x, drag.split)
    setDrag({ ...drag, width: dragged })
    onLive(dragged)
  }
  const up = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return
    setDrag(undefined)
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    // A click without a move leaves the width as it was.
    if (drag.width !== undefined) onSave(clampWidth(drag.pane + event.clientX - drag.x, drag.split))
  }
  // The browser took the pointer back: the width last dragged to is kept,
  // as today's (useResizableSplit's endDrag).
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

/** The panel itself: its header, and what the window has of the repository and the generated folder. */
export function FilesPanel({
  engine,
  session,
  read,
  repositories,
  onChoose,
  onHide,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly read: GeneratedRead
  readonly repositories: RepositoriesRead
  /** Shows another of the session's repositories (`RepositoriesStore.choose`). */
  readonly onChoose: (block: Repository["block"]) => void
  readonly onHide: () => void
}) {
  // Undefined until the person picks one: the repository, once there is one, as today's.
  const [chosen, setChosen] = useState<Context | undefined>(undefined)
  const [tab, setTab] = useState<Tab>("all")
  const generated = read._tag === "Read" ? read.generated.files.length : 0
  const repository = repositories._tag === "Read" ? repositories.shown : undefined
  // Changes appearing in the repository shown show them, as today's panel:
  // its Changed files, in the Repository context. A read that is out or
  // failed changes nothing.
  const total = repository?.changes._tag === "Read" ? repository.changes.changes.total : undefined
  const [seenTotal, setSeenTotal] = useState(0)
  if (total !== undefined && total !== seenTotal) {
    setSeenTotal(total)
    if (seenTotal === 0) {
      setTab("changed")
      setChosen("repository")
    }
  }
  // Without a repository, the generated files show whatever this says.
  const context: Context = generated === 0 ? "repository" : (chosen ?? "repository")
  return (
    <aside className="files-panel" aria-label="Files">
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
            onClick={() => setChosen("generated")}
          >
            <Counted label="Generated files" count={generated} />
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
        <FilesRead read={read} />
      )}
    </aside>
  )
}

function FilesRead({ read }: { readonly read: GeneratedRead }) {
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
        <Generated generated={read.generated} />
      )
    default: {
      const unhandled: never = read
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The generated folder's path, tree and files. */
function Generated({ generated }: { readonly generated: GeneratedFiles }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const tree = treeOf(generated.files.map(({ path }) => path))
  const byPath = new Map(generated.files.map((file) => [file.path, file]))
  const toggle = (path: string) => {
    const next = new Set(open)
    if (!next.delete(path)) next.add(path)
    setOpen(next)
  }
  const pick = (node: TreeNode) => {
    if (node._tag === "Folder") return toggle(node.path)
    setSelected(node.path)
    document.getElementById(cardId(node.path))?.scrollIntoView({ block: "start" })
  }
  return (
    <section className="files-generated" data-testid="filetree-generated">
      <p className="files-count">{countText(generated.files.length)}</p>
      {generated.truncated === true ? (
        <p className="files-note">
          {`The folder holds more files: the panel lists the first ${generated.files.length}.`}
        </p>
      ) : null}
      <FolderPath folder={generated.folder} />
      <FileTree
        label="Generated files"
        nodes={tree}
        open={open}
        selected={selected}
        onPick={pick}
      />
      {filesInTreeOrder(tree).map((path) => {
        const file = byPath.get(path)
        return file === undefined ? null : <FileCard key={path} id={cardId(path)} file={file} />
      })}
    </section>
  )
}

/** The id of a generated file's card, which a tree item scrolls to. */
const cardId = (path: string) => `generated-file-${path}`
