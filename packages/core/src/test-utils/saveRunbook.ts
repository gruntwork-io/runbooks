import { Duration, Effect, Option, Stream } from "effect"
import type { EngineClient, SessionId } from "../engine/protocol.ts"
import type { FileSystemShape } from "../services/FileSystem.ts"

/** How long it waits for the reload: well past the watcher's debounce, and within a test's 5 seconds. */
const RELOADED_WITHIN = Duration.seconds(4)

export const saveRunbook = Effect.fnUntraced(function* (
  client: EngineClient,
  session: SessionId,
  files: FileSystemShape,
  path: string,
  text: string,
) {
  const { sequence } = yield* client.GetSession({ session })
  yield* files.writeFile(path, text)
  const changed = yield* client
    .Events({ session, ...(sequence === undefined ? {} : { after: sequence }) })
    .pipe(
      Stream.filter(({ event }) => event._tag === "DocumentChanged"),
      Stream.runHead,
      Effect.timeoutOption(RELOADED_WITHIN),
    )
  if (Option.isNone(changed))
    return yield* Effect.die(
      new Error(
        `The session did not reload ${path} within ${Duration.format(RELOADED_WITHIN)} of its save: no DocumentChanged.`,
      ),
    )
  if (Option.isNone(changed.value))
    return yield* Effect.die(new Error(`The session's events ended before it reloaded ${path}.`))
})
