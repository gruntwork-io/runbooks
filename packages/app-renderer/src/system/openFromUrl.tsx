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
    <AppModal open={open} onClose={close} backdrop="open-from-url-backdrop" {...FIND_IGNORE}>
      <OpenFromUrlForm engine={engine} close={close} />
    </AppModal>
  )
}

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
          Paste a link to a runbook on GitHub or GitLab: its folder, or its runbook.mdx file.
          <br />A go-getter source works too, such as{" "}
          <code className="text-xs">github.com/org/repo//path?ref=main</code>.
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
            if (event.key !== "Enter" || event.nativeEvent.isComposing || cloning) return
            event.preventDefault()
            submit()
          }}
          placeholder="https://github.com/org/repo/tree/main/path/to/runbook"
          className="w-full rounded-md border border-input px-3 py-2 text-sm placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
          disabled={cloning}
        />
        {said === undefined ? null : (
          <p role="alert" className="text-sm wrap-anywhere text-destructive">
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
          {cloning ? "Downloading…" : "Open"}
        </Button>
      </DialogFooter>
    </>
  )
}
