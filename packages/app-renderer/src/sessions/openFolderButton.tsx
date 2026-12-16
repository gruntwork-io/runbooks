import { Effect } from "effect"
import { FolderOpen } from "lucide-react"
import { useEffect, useState } from "react"
import { type EngineClient, markedOneLine, type SessionId } from "@runbooks/core/protocol"
import { CopyPath } from "@runbooks/ui/copy-path"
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

const folderOf = (engine: EngineClient, session: SessionId): Effect.Effect<string | undefined> =>
  engine.GetSessionFolder({ session }).pipe(
    Effect.map(({ folder }) => folder),
    Effect.catch(() => Effect.succeed(undefined)),
    catchUnlessInterrupted(() => Effect.succeed(undefined)),
  )

const LABEL = "Open session directory"

export function OpenFolderButton({
  engine,
  session,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
}) {
  const [found, setFound] = useState<
    { readonly session: SessionId; readonly folder: string } | undefined
  >(undefined)
  const [said, setSaid] = useState<string | undefined>(undefined)
  useEffect(() => {
    const fiber = Effect.runFork(
      Effect.flatMap(folderOf(engine, session), (folder) =>
        Effect.sync(() => setFound(folder === undefined ? undefined : { session, folder })),
      ),
    )
    return () => fiber.interruptUnsafe()
  }, [engine, session])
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
  const folder = found?.session === session ? found.folder : undefined
  return (
    <>
      {folder === undefined ? (
        <button
          type="button"
          className="session-copy"
          aria-label={LABEL}
          title={LABEL}
          onClick={open}
        >
          <FolderOpen aria-hidden />
        </button>
      ) : (
        <CopyPath
          path={folder}
          shown={markedOneLine(folder)}
          label={LABEL}
          icon={FolderOpen}
          onPress={open}
          className="session-copy"
        />
      )}
      {said === undefined ? null : (
        <span role="status" className="text-xs text-destructive">
          {said}
        </span>
      )}
    </>
  )
}
