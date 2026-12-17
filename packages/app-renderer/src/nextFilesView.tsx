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
import { plural, sizeText } from "./files/words.ts"
import type { NextFilesShown } from "./nextFiles.ts"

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
      <MoreNextFiles more={more} />
    </section>
  )
}

export function MoreNextFiles({ more }: { readonly more: number }) {
  return more > 0 ? (
    <p className="next-files-note">
      {`${plural(more, "more file", "more files")} it would change ${more === 1 ? "isn't" : "aren't"} shown: the view lists at most ${LIMITS.maxNextFiles}.`}
    </p>
  ) : null
}

export function MoreLinesNote({ more }: { readonly more: number }) {
  return more > 0 ? (
    <p className="files-note">
      {`${more.toLocaleString("en-US")} more ${more === 1 ? "line" : "lines"} of this file ${more === 1 ? "isn't" : "aren't"} shown: the view lists at most ${LIMITS.maxNextFileLines.toLocaleString("en-US")} lines of a file.`}
    </p>
  ) : null
}

export function NextFileCard({ file }: { readonly file: NextFile }) {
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

export function NextFileBody({ diff }: { readonly diff: NextFileDiff }) {
  switch (diff._tag) {
    case "Lines":
      return diff.lines.length === 0 ? (
        <p className="files-note">The file has no lines.</p>
      ) : (
        <>
          <DiffTable lines={diff.lines} />
          <MoreLinesNote more={diff.more ?? 0} />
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
