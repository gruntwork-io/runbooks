/**
 * GitClone's view: its markdown, then, once a clone is done, today's green
 * summary (CloneResult.tsx): a check and "Clone complete", a folder and
 * how many files it downloaded, and the local path in the session's
 * working folder, as `session/target-repo`, the whole path on hover, with
 * a button that copies the whole path, as a terminal or an editor wants
 * it. The path is drawn as the frame draws one line (`ViewProps.oneLine`),
 * and said in each tooltip with its invisible characters, tabs and line
 * breaks marked (`markedOneLine`), so none reorders what the person reads.
 * It draws the summary from what the clone found (`CloneFindings`),
 * which a run that cloned nothing, a local checkout's or Use existing's,
 * doesn't give, so those draw only the markdown. The frame's task view
 * below draws the form, the buttons, the log and the outputs. As the block
 * folds them (`folds`), the frame draws no form while the summary shows,
 * and the outputs start folded, as today's.
 */
import { Check, CheckCircle, Copy, FolderOpen } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import type { Schema } from "effect"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { type FieldView, markedOneLine } from "@runbooks/core/protocol"
import type { CloneFindings } from "./findings.ts"

/** What a lookup came to (`ViewProps.lookup`'s `done`). */
type Looked =
  | { readonly _tag: "Replied"; readonly reply: Schema.Json }
  | { readonly _tag: "Failed"; readonly said: string }

/** How long the copy button shows its check mark, as today's. */
const COPIED_FOR_MS = 2000

export function GitCloneView({
  status,
  findings,
  oneLine,
  children,
}: {
  readonly status: BlockStatus | undefined
  /** What its latest clone found, once it has ended (`CloneFindings`). */
  readonly findings?: CloneFindings
  /** The frame's drawing of one line of text (`ViewProps.oneLine`). */
  readonly oneLine: (text: string) => ReactNode
  /** Whether the window is in instruction mode: `ViewProps.instructionMode`. */
  readonly instructionMode: boolean
  /** Sets the form's Git URL and Ref (`ViewProps.act`). */
  readonly act: (request: {
    readonly _tag: "SetValues"
    readonly values: Readonly<Record<string, string>>
  }) => void
  /** Asks the block's lookup (`ViewProps.lookup`). */
  readonly lookup: (request: Schema.Json, done: (outcome: Looked) => void) => () => void
  /** Draws in the block's own form (`ViewProps.slot`). */
  readonly slot: (
    field: string,
    content: { readonly node?: ReactNode; readonly placeholder?: string },
  ) => ReactNode
  /** The form's fields, as the engine has them (`ViewProps.fields`). */
  readonly fields?: ReadonlyArray<FieldView>
  readonly children?: ReactNode
}) {
  const done = status?._tag === "Done" && status.outcome === "success"
  return (
    <>
      {children}
      {done && findings !== undefined ? <CloneComplete found={findings} oneLine={oneLine} /> : null}
    </>
  )
}

function CloneComplete({
  found,
  oneLine,
}: {
  readonly found: CloneFindings
  readonly oneLine: (text: string) => ReactNode
}) {
  const marked = markedOneLine(found.path)
  const [copied, setCopied] = useState(false)
  const [notCopied, setNotCopied] = useState<string>()
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_FOR_MS)
    return () => clearTimeout(timer)
  }, [copied])
  const copy = () => {
    window.navigator.clipboard.writeText(found.path).then(
      () => {
        setNotCopied(undefined)
        setCopied(true)
      },
      (error: unknown) =>
        setNotCopied(
          `The clipboard took nothing: ${error instanceof Error ? error.message : String(error)}`,
        ),
    )
  }
  const CopyIcon = copied ? Check : Copy
  return (
    <div
      role="status"
      className="mb-3 space-y-2 rounded-md border border-success/30 bg-success-muted p-4"
    >
      <p className="m-0 flex items-center gap-2 font-medium text-success-muted-foreground">
        <CheckCircle aria-hidden="true" className="size-5" />
        Clone complete
      </p>
      {found.files === undefined ? null : (
        <p className="m-0 flex items-center gap-2 text-success-muted-foreground">
          <FolderOpen aria-hidden="true" className="size-4" />
          Downloaded {found.files} {found.files === 1 ? "file" : "files"}
        </p>
      )}
      <p className="m-0 flex items-center gap-1.5">
        <span className="shrink-0 text-sm font-medium text-success-muted-foreground">
          Local path:
        </span>
        <code
          title={marked}
          className="rounded bg-success-muted px-1.5 py-0.5 font-mono text-sm [overflow-wrap:anywhere] text-success-muted-foreground"
        >
          {oneLine(
            found.inWorkingFolder === undefined ? found.path : `session/${found.inWorkingFolder}`,
          )}
        </code>
        <button
          type="button"
          aria-label="Copy full path"
          title={copied ? "Copied!" : `Copy full path: ${marked}`}
          onClick={copy}
          className="shrink-0 cursor-pointer rounded p-1 text-success-muted-foreground hover:bg-success/10"
        >
          <CopyIcon aria-hidden="true" className="size-3.5" />
        </button>
      </p>
      {notCopied === undefined ? null : <p className="m-0 text-xs text-destructive">{notCopied}</p>}
    </div>
  )
}
