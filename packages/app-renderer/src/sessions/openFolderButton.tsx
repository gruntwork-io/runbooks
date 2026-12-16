import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { Effect } from "effect"
import { FolderOpen } from "lucide-react"
import { useEffect, useState } from "react"
import type { EngineClient, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"

const NOT_OPENED = failureLines(", so the folder was not opened")

const NOT_OPENED_FOR_MS = 6000

export const openSessionFolder = (
  engine: EngineClient,
  session: SessionId,
): Effect.Effect<string | undefined> =>
  engine.OpenSessionFolder({ session }).pipe(
    Effect.as(undefined),
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(NOT_OPENED.unanswered(error)),
      UnknownSession: () => Effect.succeed(NOT_OPENED.closed),
      Forbidden: (error) => Effect.succeed(NOT_OPENED.refused(error.command)),
      OpenFolderError: (error) => Effect.succeed(error.message),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(NOT_OPENED.failed(cause))),
  )

const LABEL = "Open session directory"

export function OpenFolderButton({
  engine,
  session,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
}) {
  const [hovered, setHovered] = useState(false)
  const [said, setSaid] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (said === undefined) return
    const timer = setTimeout(() => setSaid(undefined), NOT_OPENED_FOR_MS)
    return () => clearTimeout(timer)
  }, [said])
  const open = () => {
    setSaid(undefined)
    Effect.runFork(
      Effect.flatMap(openSessionFolder(engine, session), (why) => Effect.sync(() => setSaid(why))),
    )
  }
  return (
    <TooltipProvider delayDuration={400}>
      <Tooltip open={said !== undefined || hovered} onOpenChange={setHovered}>
        <TooltipTrigger asChild>
          <button type="button" className="session-copy" aria-label={LABEL} onClick={open}>
            <FolderOpen aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent
            side="bottom"
            className="session-tooltip"
            data-said={said === undefined ? undefined : "NotOpened"}
          >
            {said ?? LABEL}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  )
}
