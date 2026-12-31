import { CheckIcon, Copy } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { fileIn, type LaunchNotice, markedOneLine, NOT_A_RUNBOOK } from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { Button } from "@runbooks/ui/button"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { DialogDescription, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"
import { type Said, StatusRegion } from "../announced.tsx"
import { FIND_IGNORE } from "../find/matches.ts"
import { ignoreHeldKey } from "../heldKey.ts"

export type NotOpened = Extract<LaunchNotice, { readonly _tag: "NotOpened" }>
type Invalid = Extract<NotOpened["reason"], { readonly _tag: "Invalid" }>

const titleOf = (notice: LaunchNotice): string => {
  switch (notice._tag) {
    case "NotOpened":
      if (notice.reason._tag === "NotSaved") return "Can't open this session"
      if (notice.name !== undefined) return `Can't open ${markedOneLine(notice.name)}`
      return notice.remote === true ? "Can't open this runbook" : "Can't open this session"
    case "OthersNotOpened":
      return notice.count === 1
        ? "1 more runbook couldn't be opened"
        : `${notice.count} more runbooks couldn't be opened`
    case "OpenedFirst":
      return `Opened the first of ${notice.files} files`
  }
}

const invalidText = ({ remote }: NotOpened, { count }: Invalid): string => {
  const errors = count === 1 ? "1 error" : `${count} errors`
  if (remote === true)
    return `The runbook at this URL has ${errors}. Once ${count === 1 ? "it is" : "they are"} fixed there, try again.`
  return `This runbook has ${errors}. Fix ${count === 1 ? "it and save the file" : "them and save"}, then try again.`
}

const reasonText = (notice: NotOpened): string => {
  const { reason } = notice
  const from = markedOneLine(notice.from ?? "")
  switch (reason._tag) {
    case "Invalid":
      return invalidText(notice, reason)
    case "Missing":
      return `Nothing is at ${from}. It may have been moved, renamed or deleted.`
    case "NoRunbookInFolder":
      return "This folder has no runbook.mdx. Open a folder that has one, or a .mdx or .md file."
    case "NotARunbook":
      return NOT_A_RUNBOOK
    case "Unreadable":
      return `Runbooks can't read ${from}: ${markedOneLine(reason.message)}`
    case "UnknownFolder":
      return `Runbooks can't tell which folder ${from} is in. Give the runbook's full path.`
    case "AgentHasIt":
      return "An AI agent has this session open, so it can't be opened here."
    case "NotSaved":
      return "It is no longer saved."
    case "Busy":
      return "It is still opening or closing. Try again in a moment."
    case "SessionsUnreadable":
      return `Runbooks can't read your saved sessions: ${markedOneLine(reason.message)}`
    case "Remote":
      return markedOneLine(reason.message)
    case "Failed":
      return `Something in Runbooks failed. Try again; if it happens again, report an issue. Details: ${markedOneLine(reason.message)}`
  }
}

const textOf = (notice: LaunchNotice): string => {
  switch (notice._tag) {
    case "NotOpened":
      return reasonText(notice)
    case "OthersNotOpened":
      return notice.count === 1
        ? "Open it again to see why."
        : "Open them one at a time to see why."
    case "OpenedFirst":
      return `Runbooks opens one runbook at a time. It opened ${markedOneLine(notice.runbook)}.`
  }
}

const rowsOf = ({ errors }: Invalid) => errors.filter(({ rest }) => rest === undefined)

const placeOf = (runbook: string, { location: { file, span } }: Invalid["errors"][number]) =>
  `${fileIn(file, runbook)}, line ${span.start.line}`

const errorLines = (notice: LaunchNotice): ReadonlyArray<string> =>
  notice._tag === "NotOpened" && notice.reason._tag === "Invalid"
    ? rowsOf(notice.reason).map(
        (error) => `${placeOf(notice.runbook ?? "", error)}: ${markedOneLine(error.message)}`,
      )
    : []

const seen = (notice: LaunchNotice): ReadonlyArray<string | undefined> => [
  titleOf(notice),
  textOf(notice),
  notice._tag === "NotOpened" ? notice.from : undefined,
]

const newWords = (last: LaunchNotice, notice: LaunchNotice): string | undefined => {
  const errors = errorLines(notice)
  if (errors.join("\n") !== errorLines(last).join("\n") && errors[0] !== undefined)
    return `${textOf(notice)} ${errors[0]}`
  const before = seen(last)
  return seen(notice).some((part, at) => part !== before[at]) ? textOf(notice) : undefined
}

const tries = (notice: LaunchNotice | null): boolean =>
  notice?._tag === "NotOpened" && notice.retry === "running"

const COPIED: Said = { words: "Copied" }

const copied = (from: string | undefined, { errors }: Invalid): string =>
  [
    ...(from === undefined ? [] : [from]),
    ...errors.map(
      ({ location: { file, span }, message }) =>
        `${file}:${span.start.line}:${span.start.column}: ${message}`,
    ),
  ].join("\n")

function Errors({ runbook, reason }: { readonly runbook: string; readonly reason: Invalid }) {
  const more = reason.errors.reduce((sum, { rest }) => sum + (rest ?? 0), 0)
  return (
    <>
      <ul
        aria-label="Errors"
        tabIndex={0}
        className="min-h-11 space-y-2 overflow-y-auto rounded-md border border-destructive/30 bg-destructive-muted p-3 text-sm text-destructive select-text"
      >
        {rowsOf(reason).map((error, at) => (
          <li key={at} className="flex gap-3">
            <span className="shrink-0 font-semibold">{placeOf(runbook, error)}</span>
            <span className="min-w-0 wrap-anywhere">{markedOneLine(error.message)}</span>
          </li>
        ))}
      </ul>
      {more > 0 ? <p className="shrink-0 text-sm">{`And ${more} more.`}</p> : null}
    </>
  )
}

function CopyErrors({ notice, reason }: { readonly notice: NotOpened; readonly reason: Invalid }) {
  const { result, copy } = useCopyToClipboard()
  const done = result?._tag === "Copied"
  const label = reason.count === 1 ? "Copy error" : "Copy errors"
  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => void copy(copied(notice.from, reason))}
      >
        {done ? <CheckIcon aria-hidden /> : <Copy aria-hidden />}
        {done ? "Copied" : label}
      </Button>
      <StatusRegion said={done ? COPIED : undefined} />
      {result?._tag === "NotCopied" ? (
        <span role="alert" className="self-center text-sm text-destructive">
          {`Not copied: ${result.reason}`}
        </span>
      ) : null}
    </>
  )
}

const giveFocusBack = (back: HTMLElement | null) => {
  if (back !== null && back !== document.body && back.isConnected)
    back.focus({ preventScroll: true })
  else document.querySelector<HTMLElement>(".welcome button")?.focus({ preventScroll: true })
}

export function CannotOpenDialog({
  notice,
  onClose,
  onRetry,
}: {
  readonly notice: LaunchNotice | null
  readonly onClose: () => void
  readonly onRetry: () => void
}) {
  // What it said, for as long as it fades out.
  const [last, setLast] = useState(notice)
  const [said, setSaid] = useState<Said | undefined>(undefined)
  const [footer, setFooter] = useState<HTMLElement | null>(null)
  const retry = useRef<HTMLButtonElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const shown = notice ?? last
  const retries = shown?._tag === "NotOpened" && shown.retry !== "none"
  const open = notice !== null
  // A new dialog each time, as the palette is.
  const [openings, setOpenings] = useState({ open, count: 0 })
  if (openings.open !== open) setOpenings({ open, count: openings.count + (open ? 1 : 0) })
  if (notice !== null && notice !== last) {
    setLast(notice)
    // A screen reader reads the text itself as the dialog opens.
    if (!openings.open) setSaid(undefined)
    else if (!tries(notice)) {
      const words = last === null || tries(last) ? textOf(notice) : newWords(last, notice)
      if (words !== undefined) setSaid({ words })
    }
  }
  useEffect(() => {
    if (!open || footer === null || footer.contains(document.activeElement)) return
    const answer = retries ? retry.current : close.current
    answer?.focus({ preventScroll: true })
  }, [open, footer, retries])
  const closeNow = () => {
    ignoreHeldKey()
    onClose()
  }
  return (
    <AppModal
      key={openings.count}
      overOthers
      showCloseButton={false}
      open={open}
      onClose={onClose}
      onFocusBack={giveFocusBack}
      backdrop="cannot-open-backdrop"
      {...FIND_IGNORE}
      className="max-h-[calc(100dvh-4rem)] max-w-[calc(100%-4rem)] text-foreground sm:max-w-xl"
      bodyClassName="flex flex-col"
      footer={<div ref={setFooter} />}
      // The footer's buttons are drawn a render later, and the effect above focuses one.
      onOpenAutoFocus={(event) => event.preventDefault()}
      onEscapeKeyDown={(event) => {
        if (!event.repeat) ignoreHeldKey()
      }}
    >
      {shown === null ? null : (
        <>
          <DialogHeader className="min-w-0 shrink-0">
            <DialogTitle className="leading-snug wrap-anywhere">{titleOf(shown)}</DialogTitle>
            <DialogDescription className="wrap-anywhere">{textOf(shown)}</DialogDescription>
          </DialogHeader>
          <StatusRegion said={said} />
          {shown._tag !== "NotOpened" ? null : (
            <>
              {shown.reason._tag === "Invalid" ? (
                <Errors runbook={shown.runbook ?? ""} reason={shown.reason} />
              ) : null}
              {shown.from === undefined ? null : (
                <p className="shrink-0 font-mono text-xs break-all text-muted-foreground select-text">
                  {markedOneLine(shown.from)}
                </p>
              )}
              {shown.dropped === undefined ? null : (
                <p className="shrink-0 text-sm">
                  {`You dropped ${shown.dropped} files. Runbooks opens one at a time, so it tried only the first.`}
                </p>
              )}
            </>
          )}
          {footer !== null &&
            createPortal(
              <div className="flex flex-wrap justify-between gap-2">
                <div className="flex gap-2">
                  {shown._tag === "NotOpened" && shown.reason._tag === "Invalid" ? (
                    <CopyErrors notice={shown} reason={shown.reason} />
                  ) : null}
                </div>
                <div className="ml-auto flex gap-2">
                  <Button ref={close} type="button" variant="outline" onClick={closeNow}>
                    Close
                  </Button>
                  {retries ? (
                    <Button
                      ref={retry}
                      type="button"
                      aria-disabled={shown.retry === "running"}
                      className="aria-disabled:cursor-not-allowed aria-disabled:bg-primary/50 aria-disabled:not-focus-visible:border-transparent aria-disabled:text-[color-mix(in_srgb,var(--primary-foreground)_50%,var(--background))] aria-disabled:shadow-black/5 aria-disabled:hover:bg-primary/45"
                      onClick={() => {
                        ignoreHeldKey()
                        onRetry()
                      }}
                    >
                      Try again
                    </Button>
                  ) : null}
                </div>
              </div>,
              footer,
            )}
        </>
      )}
    </AppModal>
  )
}
