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
 */
import {
  ChevronRight,
  Copy,
  File as FileIcon,
  Folder,
  FolderOpen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react"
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
import {
  type EngineClient,
  type GeneratedFile,
  type GeneratedFiles,
  LIMITS,
  type SessionId,
} from "@runbooks/core/protocol"
import { FollowingContext } from "../following.ts"
import { type GeneratedRead, makeGeneratedStore } from "./generatedFiles.ts"
import { filesInTreeOrder, rowsOf, type TreeNode, treeOf } from "./tree.ts"
import { clampWidth, type Held, keyedWidth, shownWidth } from "./width.ts"

/** "1 file generated", "3 files generated". */
export const countText = (count: number): string =>
  `${count} ${count === 1 ? "file" : "files"} generated`

/** A size as today's panel writes one: bytes, KB or MB. */
export const sizeText = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`

/** A text's lines, as a card counts them: a last newline ends a line, it starts none. */
export const lineCount = (text: string): number =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0)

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
  const selectWidth = () => settings.get()?.runbookWidth ?? null
  const saved = useSyncExternalStore(settings.subscribe, selectWidth, selectWidth)
  const [held, setHeld] = useState<Held | undefined>(undefined)
  // Undefined until the person shows or hides the panel: then it shows itself once there are files.
  const [chosen, setChosen] = useState<boolean | undefined>(undefined)
  const [narrow, setNarrow] = useState<"runbook" | "files">("runbook")
  const hasFiles = read._tag === "Read" && read.generated.files.length > 0
  const shown = chosen ?? hasFiles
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
      <FilesPanel read={read} onHide={() => setChosen(false)} />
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
    | { readonly x: number; readonly pane: number; readonly split: number; readonly moved: boolean }
    | undefined
  >(undefined)
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setDrag({ x: event.clientX, ...measured(event.currentTarget), moved: false })
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return
    if (event.clientX === drag.x && !drag.moved) return
    setDrag({ ...drag, moved: true })
    onLive(clampWidth(drag.pane + event.clientX - drag.x, drag.split))
  }
  const up = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return
    setDrag(undefined)
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    // A click without a move leaves the width as it was.
    if (drag.moved) onSave(clampWidth(drag.pane + event.clientX - drag.x, drag.split))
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
      onPointerCancel={() => setDrag(undefined)}
      onKeyDown={key}
      onDoubleClick={() => onSave(null)}
    />
  )
}

/** The panel itself: its header, and what the window has of the generated folder. */
export function FilesPanel({
  read,
  onHide,
}: {
  readonly read: GeneratedRead
  readonly onHide: () => void
}) {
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
      <FilesRead read={read} />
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
      <ul className="files-tree" role="tree" aria-label="Generated files">
        {rowsOf(tree, open).map(({ node, level, setSize, position }) => (
          <li
            key={node.path}
            role="treeitem"
            aria-label={node.name}
            aria-level={level}
            aria-setsize={setSize}
            aria-posinset={position}
            aria-expanded={node._tag === "Folder" ? open.has(node.path) : undefined}
            aria-selected={node._tag === "File" ? selected === node.path : undefined}
            tabIndex={0}
            style={{ paddingLeft: `${(level - 1) * 0.875 + 0.25}rem` }}
            onClick={() => pick(node)}
            onKeyDown={(event) => {
              const folder = node._tag === "Folder"
              const opens =
                event.key === "Enter" ||
                event.key === " " ||
                (folder && event.key === (open.has(node.path) ? "ArrowLeft" : "ArrowRight"))
              if (!opens) return
              event.preventDefault()
              pick(node)
            }}
          >
            {node._tag === "Folder" ? (
              <>
                <ChevronRight aria-hidden data-open={open.has(node.path) ? "" : undefined} />
                {open.has(node.path) ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}
              </>
            ) : (
              <FileIcon aria-hidden />
            )}
            <span>{node.name}</span>
          </li>
        ))}
      </ul>
      {filesInTreeOrder(tree).map((path) => {
        const file = byPath.get(path)
        return file === undefined ? null : <FileCard key={path} file={file} />
      })}
    </section>
  )
}

/** The id of a file's card, which a tree item scrolls to. */
const cardId = (path: string) => `generated-file-${path}`

/** The folder, as today's panel shows it (`./generated`), and a button that copies its full path. */
function FolderPath({ folder }: { readonly folder: string }) {
  const [copied, setCopied] = useState<"Copied" | "Not copied" | undefined>(undefined)
  const copy = () => {
    navigator.clipboard.writeText(folder).then(
      () => setCopied("Copied"),
      () => setCopied("Not copied"),
    )
  }
  return (
    <div className="files-path">
      <span title={folder}>{`./${folder.split(/[\\/]/).at(-1) ?? ""}`}</span>
      <button
        type="button"
        title={`Copy full path: ${folder}`}
        aria-label={`Copy full path: ${folder}`}
        onClick={copy}
      >
        <Copy aria-hidden />
      </button>
      {copied === undefined ? null : (
        <span className="files-copied" role="status">
          {copied}
        </span>
      )}
    </div>
  )
}

/** A generated file's card: its path, its lines and its text, or why it has none. */
function FileCard({ file }: { readonly file: GeneratedFile }) {
  const { content } = file
  return (
    <article className="files-card" id={cardId(file.path)} data-testid={`code-file-${file.path}`}>
      <header>
        <span className="files-card-path">{file.path}</span>
        {content._tag === "Text" ? (
          <span className="files-card-lines">
            {`${lineCount(content.text)} ${lineCount(content.text) === 1 ? "line" : "lines"}`}
          </span>
        ) : null}
      </header>
      <FileText file={file} />
    </article>
  )
}

function FileText({ file }: { readonly file: GeneratedFile }) {
  const { content } = file
  switch (content._tag) {
    case "Text":
      return (
        <pre>
          <code>{content.text}</code>
        </pre>
      )
    case "Binary":
      return <p className="files-note">{`Binary file (${sizeText(file.size)}), not shown.`}</p>
    case "TooLarge":
      return (
        <p className="files-note">{`File too large to display inline (${sizeText(file.size)}).`}</p>
      )
    case "Skipped":
      return (
        <p className="files-note">
          {`The panel shows at most ${sizeText(LIMITS.maxGeneratedChars)} of text at once, so this file's isn't shown.`}
        </p>
      )
    case "Unreadable":
      return <p className="files-note">{`Can't show this file: ${content.reason}`}</p>
    default: {
      const unhandled: never = content
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}
