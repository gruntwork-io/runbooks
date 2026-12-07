/**
 * For a block's tests of what a reload keeps of it, through a client as a
 * window drives it: saving the runbook as an editor would, in a session
 * opened with a watch mode that reloads it (`runbook`, `runbookAndFiles`).
 */
import { Duration, Effect, Option, Stream } from "effect"
import type { EngineClient, SessionId } from "../engine/protocol.ts"
import type { FileSystemShape } from "../services/FileSystem.ts"

/** How long it waits for the reload: well past the watcher's debounce, and within a test's 5 seconds. */
const RELOADED_WITHIN = Duration.seconds(4)

/**
 * Writes `text` at `path`, the session's runbook, once, and waits until
 * the session takes it (`DocumentChanged`), after the watcher's debounce.
 * Dies, saying so, if it takes none within `RELOADED_WITHIN`, as when it
 * holds the reload back while a block runs or refuses the runbook.
 */
export const saveRunbook = Effect.fnUntraced(function* (
  client: EngineClient,
  session: SessionId,
  files: FileSystemShape,
  path: string,
  text: string,
) {
  const { sequence } = yield* client.GetSession({ session })
  yield* files.writeFile(path, text)
  // The session's events after the save, replayed from its log, so none is missed however late this subscribes.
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
