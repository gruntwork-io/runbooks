/**
 * What a task that renders its output (Template, TemplateInline with
 * `generateFile`) would write if the person clicked Update, drawn above
 * its buttons once it has run (`ShownView.nextFiles`): the button reads
 * Generate the first time and Update after, so the person reviews a live
 * diff of what it would write before it does.
 *
 * - While the engine renders it, it says so, and Update waits.
 * - Rendered, it lists each file Update would add, change or remove in
 *   the output folder, against what is there now, with its lines, drawn
 *   as the Files panel draws a repository's diff (`files/diffCard.tsx`):
 *   at most `LIMITS.maxNextFiles` files, and a line that says how many
 *   more there are; a file lists at most `LIMITS.maxNextFileLines` lines,
 *   and a line says how many more. Update then names that render, and writes exactly it
 *   (`RunBlock.nextFilesVersion`): a file edited since shows in the next
 *   diff instead, and nothing is written.
 * - With nothing to change, it says so and Update is not offered: a click
 *   would write the same files again.
 * - A render that failed says why. Update is still offered: the run
 *   renders again, and its status says why it fails.
 */
import { ChevronRight } from "lucide-react"
import { useState } from "react"
import {
  LIMITS,
  markedOneLine,
  type NextFile,
  type NextFileDiff,
  type NextFilesState,
  type NextFilesVersion,
} from "@runbooks/core/protocol"
import { ChangeIcon, changeWord, DiffTable, Proportion } from "./files/diffCard.tsx"
import { sizeText } from "./files/words.ts"
import type { NextFilesShown } from "./nextFiles.ts"

/**
 * What a task's run button does while it shows its next files: a run as
 * it is (none shown: Generate, or a run that renders again), none while
 * they are on their way, none at all when nothing would change and the
 * block is done, or Update at the version shown. A block that is not done,
 * as after a reset, is run even when nothing would change: its run is what
 * makes it done.
 */
export type UpdateOffer =
  | { readonly _tag: "Run" }
  | { readonly _tag: "Waiting" }
  | { readonly _tag: "Nothing" }
  | { readonly _tag: "Update"; readonly version: NextFilesVersion }

export function updateOffer(
  state: NextFilesState | undefined,
  shown: NextFilesShown | undefined,
  ended = true,
): UpdateOffer {
  if (state === undefined || state._tag === "Failed") return { _tag: "Run" }
  if (state._tag === "Rendering" || shown === undefined) return { _tag: "Waiting" }
  switch (shown._tag) {
    // No diff shown, so no Update writes one unseen.
    case "Reading":
    case "Failed":
      return { _tag: "Waiting" }
    case "Read":
      return shown.next.files.length > 0
        ? { _tag: "Update", version: shown.next.version }
        : ended
          ? { _tag: "Nothing" }
          : { _tag: "Run" }
    default: {
      const unhandled: never = shown
      throw new Error(`The view has no offer for ${JSON.stringify(unhandled)}.`)
    }
  }
}

const CHECKING = "Checking what Update would change…"

/** What Update would write, as `state` and the read of it (`shown`) say. */
export function NextFilesView({
  state,
  shown,
}: {
  readonly state: NextFilesState | undefined
  readonly shown: NextFilesShown | undefined
}) {
  if (state === undefined) return null
  switch (state._tag) {
    case "Rendering":
      return (
        <p className="next-files-note" role="status">
          {CHECKING}
        </p>
      )
    case "Failed":
      return (
        <p className="next-files-note">{`Update can't show what it would change: ${state.message}`}</p>
      )
    case "Rendered":
      return <Read shown={shown} />
    default: {
      const unhandled: never = state
      throw new Error(`The view has no state ${JSON.stringify(unhandled)}.`)
    }
  }
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

function Read({ shown }: { readonly shown: NextFilesShown | undefined }) {
  if (shown === undefined || shown._tag === "Reading")
    return (
      <p className="next-files-note" role="status">
        {CHECKING}
      </p>
    )
  if (shown._tag === "Failed") return <p className="next-files-note">{shown.line}</p>
  const { files, total, folder } = shown.next
  if (files.length === 0)
    return (
      <p className="next-files-note" role="status">
        {`Nothing to update: the files in ${folder} are as it would write them.`}
      </p>
    )
  const more = total - files.length
  return (
    <section className="next-files" aria-label="What Update would change">
      <p className="next-files-summary" role="status">
        {`Update would change ${plural(total, "file", "files")} in ${folder}:`}
      </p>
      {files.map((file) => (
        <NextFileCard key={file.path} file={file} />
      ))}
      {more > 0 ? (
        <p className="next-files-note">
          {`${plural(more, "more file", "more files")} it would change ${more === 1 ? "isn't" : "aren't"} shown: the view lists at most ${LIMITS.maxNextFiles}.`}
        </p>
      ) : null}
    </section>
  )
}

/** One file Update would add, change or remove: a header that folds it, and its lines. */
function NextFileCard({ file }: { readonly file: NextFile }) {
  const [folded, setFolded] = useState(false)
  return (
    <article className="files-card files-diff" data-testid={`next-file-${file.path}`}>
      <header>
        <button
          type="button"
          className="files-diff-toggle"
          aria-expanded={!folded}
          aria-description={changeWord(file.change)}
          onClick={() => setFolded(!folded)}
        >
          <ChevronRight aria-hidden data-open={folded ? undefined : ""} />
          <ChangeIcon change={file.change} />
          {/* A name the template made: an invisible character, a tab or a line break in it is marked, as in a tooltip. */}
          <span className="files-card-path">{markedOneLine(file.path)}</span>
          {file.additions > 0 ? (
            <span className="files-additions">{` +${file.additions}`}</span>
          ) : null}
          {file.deletions > 0 ? (
            <span className="files-deletions">{` -${file.deletions}`}</span>
          ) : null}
        </button>
        <Proportion additions={file.additions} deletions={file.deletions} />
      </header>
      {folded ? null : <NextFileBody diff={file.diff} />}
    </article>
  )
}

function NextFileBody({ diff }: { readonly diff: NextFileDiff }) {
  switch (diff._tag) {
    case "Lines":
      return diff.lines.length === 0 ? (
        <p className="files-note">The file has no lines.</p>
      ) : (
        <>
          <DiffTable lines={diff.lines} />
          {diff.more === undefined || diff.more === 0 ? null : (
            <p className="files-note">
              {`${diff.more.toLocaleString("en-US")} more ${diff.more === 1 ? "line" : "lines"} of this file ${diff.more === 1 ? "isn't" : "aren't"} shown: the view lists at most ${LIMITS.maxNextFileLines.toLocaleString("en-US")} lines of a file.`}
            </p>
          )}
        </>
      )
    case "Binary":
      return <p className="files-note">Binary file: its diff isn't shown.</p>
    case "TooLarge":
      return (
        <p className="files-note">
          {`A version of this file is larger than ${sizeText(LIMITS.maxNextFileBytes)}, too large to diff inline.`}
        </p>
      )
    case "Skipped":
      return (
        <p className="files-note">
          {`The view shows at most ${LIMITS.maxNextFilesLines.toLocaleString("en-US")} lines and ${sizeText(LIMITS.maxNextFilesChars)} of diffs at once, so this file's isn't shown.`}
        </p>
      )
    case "Unreadable":
      return <p className="files-note">{`Can't show this file's diff: ${diff.reason}`}</p>
    default: {
      const unhandled: never = diff
      throw new Error(`The view has no diff for ${JSON.stringify(unhandled)}.`)
    }
  }
}
