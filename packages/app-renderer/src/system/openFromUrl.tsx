/**
 * The Open from URL dialog, as today's
 * (web/src/components/layout/OpenUrlModal.tsx): a field for a runbook's
 * link, which Open or Enter sends main (`OpenFromUrl`). Main clones its
 * repository and opens the runbook in place of the one the window shows,
 * then reloads the page, which shows it. Why it couldn't shows under the
 * field, in main's words (`RemoteSourceError`), until the field changes:
 * a link longer than `OpenFromUrl` takes (`LIMITS.maxRemoteSourceLength`)
 * is not sent, and the dialog says so in its own.
 * Cancel, Escape, a click outside it or focus leaving it closes it, and
 * stops a clone under way, so nothing opens. File > Open from URL… and the
 * palette's row (the `openFromUrl` window command, system/commands.ts) open
 * it (`WindowCommands.openFromUrl`).
 */
import { Effect, type Fiber } from "effect"
import { Loader2 } from "lucide-react"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import type { RpcClientError } from "effect/rpc"
import {
  type EngineClient,
  type Forbidden,
  LIMITS,
  type RemoteSourceError,
} from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { Button } from "@runbooks/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import type { WindowCommands } from "../palette/windowCommands.ts"

const NOT_OPENED = failureLines(", so nothing was opened")

/** Why main opened nothing, as the dialog says it: main's words for a source it couldn't open. */
const notOpened = (
  error: RemoteSourceError | Forbidden | RpcClientError.RpcClientError,
): string => {
  switch (error._tag) {
    case "RemoteSourceError":
      return error.message
    case "Forbidden":
      return NOT_OPENED.refused(error.command)
    case "RpcClientError":
      return NOT_OPENED.unanswered(error)
  }
}

export function OpenFromUrlDialog({
  engine,
  commands,
}: {
  readonly engine: EngineClient
  readonly commands: WindowCommands
}) {
  const open = useSyncExternalStore(commands.openFromUrl.subscribe, commands.openFromUrl.get)
  const close = () => commands.setOpenFromUrl(false)
  return (
    <AppModal
      open={open}
      onClose={close}
      backdrop="open-from-url-backdrop"
      {...FIND_IGNORE}
      className="grid-cols-[minmax(0,1fr)]"
    >
      <OpenFromUrlForm engine={engine} close={close} />
    </AppModal>
  )
}

/** The dialog's content, which starts empty each time the dialog opens: Radix mounts it then. */
function OpenFromUrlForm({
  engine,
  close,
}: {
  readonly engine: EngineClient
  readonly close: () => void
}) {
  const [url, setUrl] = useState("")
  const [said, setSaid] = useState<string | undefined>(undefined)
  const [cloning, setCloning] = useState(false)
  // The request under way: closing the dialog unmounts this, which stops it.
  const asking = useRef<Fiber.Fiber<void> | undefined>(undefined)
  useEffect(() => () => asking.current?.interruptUnsafe(), [])

  const failed = (message: string) =>
    Effect.sync(() => {
      setSaid(message)
      setCloning(false)
    })
  const submit = () => {
    const source = url.trim()
    if (source === "" || cloning) return
    // Checked here, not cut by the field's `maxLength`: a pasted link cut
    // short would be sent, and fail as some other link, or open one.
    if (source.length > LIMITS.maxRemoteSourceLength) {
      setSaid(
        `A link is at most ${LIMITS.maxRemoteSourceLength} characters; this one has ${source.length}.`,
      )
      return
    }
    setSaid(undefined)
    setCloning(true)
    asking.current = Effect.runFork(
      engine.OpenFromUrl({ source }).pipe(
        Effect.flatMap(() => Effect.sync(close)),
        Effect.catch((error) => failed(notOpened(error))),
        catchUnlessInterrupted((cause) => failed(NOT_OPENED.failed(cause))),
      ),
    )
  }

  return (
    <>
      <DialogHeader className="min-w-0 pr-6">
        <DialogTitle>Open from URL</DialogTitle>
        <DialogDescription>
          Paste a GitHub or GitLab link to a runbook directory or runbook.mdx file, or a go-getter
          source such as <code className="text-xs">github.com/org/repo//path?ref=main</code>.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3">
        <input
          type="text"
          aria-label="Runbook URL"
          value={url}
          onChange={(event) => {
            setUrl(event.target.value)
            setSaid(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || cloning) return
            event.preventDefault()
            submit()
          }}
          placeholder="https://github.com/org/repo/tree/main/path/to/runbook"
          className="w-full rounded-md border border-input px-3 py-2 text-sm placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          disabled={cloning}
        />
        {said === undefined ? null : (
          <p role="alert" className="text-sm text-destructive">
            {said}
          </p>
        )}
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button type="button" disabled={url.trim() === "" || cloning} onClick={submit}>
          {cloning ? <Loader2 className="size-4 animate-spin" /> : null}
          {cloning ? "Cloning..." : "Open"}
        </Button>
      </DialogFooter>
    </>
  )
}
