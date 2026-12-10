import { Duration, Effect, Option, Stream } from "effect"
import type { EngineClient, SessionId } from "../engine/protocol.ts"
import { WATCH_DEBOUNCE } from "../engine/watcher.ts"
import type { FileSystemShape } from "../services/FileSystem.ts"

export const RELOADED_WITHIN = Duration.times(WATCH_DEBOUNCE, 12)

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
