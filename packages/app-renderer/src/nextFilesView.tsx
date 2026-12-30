import { CheckIcon, ChevronRight, Clock, Info } from "lucide-react"
import { useContext, useState } from "react"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  LIMITS,
  markedOneLine,
  type NextFile,
  type NextFileDiff,
  type NextFilesState,
  type NextFilesVersion,
  type RunId,
} from "@runbooks/core/protocol"
import { StepButton } from "@runbooks/ui/step-button"
import { useEditedFiles } from "./following.ts"
import { ChangeIcon, changeWord, DiffTable, Proportion } from "./files/diffCard.tsx"
import {
  type BlockId,
  type BlockNotice,
  noticeOf,
  reasonPhrase,
  type Written,
  writtenLine,
} from "./files/pendingText.ts"
import { useWaiting } from "./files/pendingStore.ts"
import { FilesRevealContext } from "./files/reveal.ts"
import { plural, sizeText } from "./files/words.ts"
import type { NextFilesShown } from "./nextFiles.ts"

export type UpdateOffer =
  | { readonly _tag: "Run" }
  | { readonly _tag: "Waiting" }
  | { readonly _tag: "Nothing" }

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
      return shown.next.files.length === 0 && !ended ? { _tag: "Run" } : { _tag: "Nothing" }
    default: {
      const unhandled: never = shown
      throw new Error(`The view has no offer for ${JSON.stringify(unhandled)}.`)
    }
  }
}

const CHECKING = "Checking what the template would change…"

export function NextFilesView({
  block,
  written,
  state,
  shown,
  act,
  run,
  heard,
}: {
  readonly block: BlockId | undefined
  readonly written: Written | undefined
  readonly state: NextFilesState | undefined
  readonly shown: NextFilesShown | undefined
  readonly act: (request: ViewRequest) => void
  readonly run?: RunId | undefined
  readonly heard: (word: string) => string
}) {
  const reveals = useContext(FilesRevealContext)
  const choice = useEditedFiles()
  const next =
    state?._tag === "Rendered" && shown?._tag === "Read" && shown.next.files.length > 0
      ? shown.next
      : undefined
  const notice = next === undefined ? undefined : noticeOf(next, choice)
  const waiting = useWaiting(block)
  const waits = waiting !== undefined
  // Once a run's line has said its changes wait, its words changing back is no news to read aloud.
  const [quietRun, setQuietRun] = useState<RunId | null | undefined>(null)
  if (waits && notice !== undefined && quietRun !== run) setQuietRun(run)
  const line = written === undefined ? "" : writtenLine(written, next ?? waiting, waits)
  const summary =
    block === undefined || line === "" ? null : (
      <div
        className="block-written-row"
        data-testid="block-written-row"
        data-waits={waits ? "" : undefined}
        role={waits || quietRun === run ? undefined : "status"}
      >
        <CheckIcon aria-hidden />
        <span>{line}</span>
        <StepButton
          variant="link"
          size="sm"
          onPress={() => reveals.request(block, "changed", written?.firstFile)}
        >
          Changed files
        </StepButton>
      </div>
    )
  return (
    <>
      {summary === null && notice === undefined ? null : (
        <section className="block-written" aria-label="What the block wrote">
          {summary}
          {block === undefined || next === undefined || notice === undefined ? null : (
            <NoticeRow
              notice={notice}
              block={block}
              version={next.version}
              act={act}
              heard={heard}
            />
          )}
        </section>
      )}
      <NextFilesNote state={state} shown={shown} summarized={summary !== null} />
    </>
  )
}

function NoticeRow({
  notice: { tone, text, action },
  block,
  version,
  act,
  heard,
}: {
  readonly notice: BlockNotice
  readonly block: BlockId
  readonly version: NextFilesVersion
  readonly act: (request: ViewRequest) => void
  readonly heard: (word: string) => string
}) {
  const reveals = useContext(FilesRevealContext)
  const Icon = tone === "kept" ? Info : Clock
  return (
    <div
      className="block-written-row"
      data-testid="block-written-row"
      data-tone={tone}
      role="status"
    >
      <Icon aria-hidden />
      <span>{text}</span>
      {action === undefined ? null : action === "accept" ? (
        <StepButton
          size="sm"
          aria-label={heard("Accept all")}
          onPress={() => act({ _tag: "RunBlock", nextFilesVersion: version })}
        >
          Accept all
        </StepButton>
      ) : (
        <StepButton
          variant="link"
          size="sm"
          onPress={() => reveals.request(block, action === "pending" ? "pending" : "changed")}
        >
          {action === "pending" ? "Review in Pending" : "See them"}
        </StepButton>
      )}
    </div>
  )
}

function NextFilesNote({
  state,
  shown,
  summarized,
}: {
  readonly state: NextFilesState | undefined
  readonly shown: NextFilesShown | undefined
  readonly summarized: boolean
}) {
  if (state === undefined) return null
  switch (state._tag) {
    case "Rendering":
      return (
        <p className="next-files-note" data-testid="next-files-note" role="status">
          {CHECKING}
        </p>
      )
    case "Failed":
      return (
        <p
          className="next-files-note"
          data-testid="next-files-note"
        >{`Can't show what the template would change: ${state.message}`}</p>
      )
    case "Rendered":
      return <Read shown={shown} summarized={summarized} />
    default: {
      const unhandled: never = state
      throw new Error(`The view has no state ${JSON.stringify(unhandled)}.`)
    }
  }
}

function Read({
  shown,
  summarized,
}: {
  readonly shown: NextFilesShown | undefined
  readonly summarized: boolean
}) {
  if (shown === undefined || shown._tag === "Reading")
    return (
      <p className="next-files-note" data-testid="next-files-note" role="status">
        {CHECKING}
      </p>
    )
  if (shown._tag === "Failed")
    return (
      <p className="next-files-note" data-testid="next-files-note">
        {shown.line}
      </p>
    )
  const { files, folder } = shown.next
  return files.length === 0 && !summarized ? (
    <p className="next-files-note" data-testid="next-files-note" role="status">
      {`Nothing to update: the files in ${folder} are as it would write them.`}
    </p>
  ) : null
}

export function MoreNextFiles({ more }: { readonly more: number }) {
  return more > 0 ? (
    <p className="next-files-note" data-testid="next-files-note">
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
    <article
      className="files-card files-diff"
      data-testid={`next-file-${markedOneLine(file.path)}`}
    >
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
    case "Unreadable": {
      const cause = reasonPhrase(diff.reason)
      return (
        <p className="files-note">{`Can't show this file's diff${cause === undefined ? "" : `: ${cause}`}.`}</p>
      )
    }
    default: {
      const unhandled: never = diff
      throw new Error(`The view has no diff for ${JSON.stringify(unhandled)}.`)
    }
  }
}
