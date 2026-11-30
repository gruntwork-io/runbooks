/**
 * The window commands main sends (`WatchWindowCommands`): the window runs
 * each with the `run` it is mounted with. Which action an id names is
 * decided where `run` comes from, the command palette's one list of window
 * commands; here is only the watch.
 */
import { Effect, Stream } from "effect"
import type { EngineClient, WindowCommand } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"

/**
 * Calls `run` with each window command main sends, in order, until
 * unmounting interrupts. When the watch fails or ends, as the engine
 * stopping ends it, the window runs no more, and nothing else changes.
 */
export const followWindowCommands = (
  engine: EngineClient,
  run: (command: WindowCommand) => void,
): Effect.Effect<void> =>
  Stream.runForEach(engine.WatchWindowCommands(), ({ command }) =>
    Effect.sync(() => run(command)),
  ).pipe(catchUnlessInterrupted(() => Effect.void))
