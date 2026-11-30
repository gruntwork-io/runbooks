/**
 * The window commands main sends (`WatchWindowCommands`): the window runs
 * each with the `run` it is mounted with. Which action an id names is
 * decided where `run` comes from, the command palette's one list of window
 * commands; here is only the watch.
 */
import { Effect, Stream } from "effect"
import type { EngineClient, WindowCommand } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, defectText, failureLines } from "../defect.ts"

const NOT_FOLLOWED = failureLines(", so the window runs no more of main's menu commands")

/**
 * Calls `run` with each window command main sends, in order, until
 * unmounting interrupts. A command whose `run` throws goes to `log`, and
 * the next still runs. When the watch fails, `log` says why, and the
 * window runs no more; when it ends, as the engine stopping ends it, it
 * just ends. Nothing else changes either way.
 */
export const followWindowCommands = (
  engine: EngineClient,
  run: (command: WindowCommand) => void,
  log: (line: string) => void = (line) => console.error(line),
): Effect.Effect<void> =>
  Stream.runForEach(engine.WatchWindowCommands(), ({ command }) =>
    Effect.sync(() => run(command)).pipe(
      catchUnlessInterrupted((cause) =>
        Effect.sync(() => log(`The window could not run ${command}: ${defectText(cause)}`)),
      ),
    ),
  ).pipe(
    Effect.catchTags({
      Forbidden: (error) => Effect.sync(() => log(NOT_FOLLOWED.refused(error.command))),
      RpcClientError: (error) => Effect.sync(() => log(NOT_FOLLOWED.unanswered(error))),
    }),
    catchUnlessInterrupted((cause) => Effect.sync(() => log(NOT_FOLLOWED.failed(cause)))),
    // A `log` may return what it logged to, as an array's push does.
    Effect.asVoid,
  )
