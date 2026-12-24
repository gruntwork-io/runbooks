import { Effect } from "effect"
import { useContext } from "react"
import type { BlockView, FilesOnDisk } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { BlockLink } from "./blockLink.tsx"
import { ErrorList } from "./errorList.tsx"
import { FollowingContext, useDocument, useInstructionMode, useReloading } from "./following.ts"
import { reloadOver, type Reloading } from "./reload.ts"

type FileOnDisk = FilesOnDisk["files"][number]
type Changed = Extract<FileOnDisk, { readonly _tag: "Changed" }>
type DiffLine = Changed["hunks"][number]["lines"][number]

export function ScriptChange({
  block,
  onDisk,
  onPage,
  runbook,
}: {
  readonly block: BlockView["block"]
  readonly onDisk: FilesOnDisk
  readonly onPage: ReadonlySet<string>
  readonly runbook: string
}) {
  const following = useContext(FollowingContext)
  const instructionMode = useInstructionMode()
  const answer = reloadOver(useReloading(block), onDisk, useDocument())
  const last = onDisk.files.length - 1
  return (
    <section className="script-change" aria-label="Script changed">
      <p className="script-change-title">
        <strong>Script changed</strong>
      </p>
      <p>
        The files below changed on disk since Runbooks read them. Until you reload the script, the
        block keeps the version Runbooks read. Review the change first.
      </p>
      <div className="script-change-diff" data-testid="script-change-diff">
        {onDisk.files.map((file, index) => (
          <FileDiff key={file.path} file={file} cut={onDisk.truncated === true && index === last} />
        ))}
      </div>
      <div className="script-change-actions">
        {instructionMode ? (
          <p>Turn off instruction mode to reload the script.</p>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={answer?._tag === "Asking" || answer?._tag === "Reloaded"}
            onClick={() => {
              ignoreRepeatedClicks()
              Effect.runFork(following.reload(block, onDisk.hash))
            }}
          >
            Reload script
          </Button>
        )}
        {onDisk.truncated === true ? (
          <span className="script-change-cut">
            {instructionMode
              ? "The diff is cut short: the change goes on past it."
              : "The diff is cut short. Reload script takes the whole change, the part not shown too."}
          </span>
        ) : null}
      </div>
      {answer === undefined ? null : <Answer answer={answer} onPage={onPage} runbook={runbook} />}
    </section>
  )
}

function Answer({
  answer,
  onPage,
  runbook,
}: {
  readonly answer: Reloading["answer"]
  readonly onPage: ReadonlySet<string>
  readonly runbook: string
}) {
  switch (answer._tag) {
    case "Asking":
    case "Reloaded":
      return null
    case "NotShown":
      return (
        <p className="script-change-said">
          The files changed again. The newer change shows here once Runbooks reads it.
        </p>
      )
    case "Running":
      return (
        <div className="script-change-said">
          <p>
            The script didn't reload: nothing reloads while a block runs. Reload it once these stop:
          </p>
          <ul>
            {answer.blocks.map((running) => (
              <li key={running}>
                <BlockLink block={running} onPage={onPage} />
              </li>
            ))}
          </ul>
        </div>
      )
    case "Invalid":
      return (
        <div className="script-change-said">
          <p>
            {`The script wasn't reloaded, so this block still uses the old version. The new one has ${
              answer.errors.length === 1 ? "an error" : "errors"
            }:`}
          </p>
          <ErrorList errors={answer.errors} runbook={runbook} />
        </div>
      )
    case "Failed":
      return <p className="script-change-said">{answer.line}</p>
    default: {
      const unhandled: never = answer
      throw new Error(`The notice has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function FileDiff({ file, cut }: { readonly file: FileOnDisk; readonly cut: boolean }) {
  if (file._tag === "Unreadable")
    return (
      <div className="diff-file">
        <p className="diff-path">{file.reason}</p>
      </div>
    )
  return (
    <div className="diff-file">
      <p className="diff-path">
        <code>{file.path}</code>
        {` ${changed(file.change)}`}
      </p>
      {file.hunks.length > 0 || cut ? null : (
        <p>
          {file.change === "modified"
            ? "Its lines are the same: only line endings, a final newline or the file's mode differ."
            : "It is empty."}
        </p>
      )}
      {file.hunks.map((hunk, index) => (
        <pre key={index} className="diff-hunk">
          {[`@@ -${hunk.heldLine} +${hunk.diskLine} @@`, ...hunk.lines.map(signed)].join("\n")}
        </pre>
      ))}
    </div>
  )
}

function changed(change: Changed["change"]): string {
  switch (change) {
    case "modified":
      return "changed"
    case "created":
      return "is new"
    case "deleted":
      return "was deleted"
    default: {
      const unhandled: never = change
      throw new Error(`The notice has no words for the change ${String(unhandled)}.`)
    }
  }
}

function signed(line: DiffLine): string {
  switch (line.kind) {
    case "context":
      return ` ${line.text}`
    case "deletion":
      return `-${line.text}`
    case "addition":
      return `+${line.text}`
    default: {
      const unhandled: never = line.kind
      throw new Error(`The notice has no sign for the line ${String(unhandled)}.`)
    }
  }
}
