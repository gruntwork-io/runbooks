/** Every id in WINDOW_COMMANDS must name an action in the palette's list of window commands. */
import { Effect, Stream } from "effect"
import type { EngineClient, WindowCommand } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, defectText, failureLines } from "../defect.ts"

const NOT_FOLLOWED = failureLines(", so the window runs no more of main's menu commands")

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
    Effect.asVoid,
  )
