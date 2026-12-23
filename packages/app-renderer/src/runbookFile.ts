import { Effect } from "effect"
import { createContext } from "react"
import { type EngineClient, markedOneLine, type SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

const NOT_OPENED = failureLines(", so the folder was not opened")

const gone = (file: string): string => {
  const slash = file.lastIndexOf("/")
  const at = file.startsWith("/") ? slash : Math.max(slash, file.lastIndexOf("\\"))
  const folder = file.slice(0, at) || "/"
  return `Runbooks can't find ${markedOneLine(file.slice(at + 1))} in ${markedOneLine(folder)}. It may have been moved or deleted.`
}

/** Why the runbook's file was not shown in the file manager, when it wasn't. */
export const showRunbookFile = (
  engine: EngineClient,
  session: SessionId,
): Effect.Effect<string | undefined> =>
  engine.ShowRunbookFile({ session }).pipe(
    Effect.as(undefined),
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(NOT_OPENED.unanswered(error)),
      UnknownSession: () => Effect.succeed(NOT_OPENED.closed),
      Forbidden: (error) => Effect.succeed(NOT_OPENED.refused(error.command)),
      OpenFolderError: (error) => Effect.succeed(error.message),
      RunbookFileGone: (error) => Effect.succeed(gone(error.path)),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(NOT_OPENED.failed(cause))),
  )

export const RunbookFileContext = createContext<Effect.Effect<string | undefined>>(
  Effect.succeed(undefined),
)
