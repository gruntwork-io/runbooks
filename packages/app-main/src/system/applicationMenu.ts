import { app, type BrowserWindow, dialog, Menu } from "electron"
import { Effect, FiberSet, Semaphore, type Queue, type Scope } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"
import { recentSessionsOf } from "@runbooks/core/domain/system/recentSessions"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed, SavedSessionSummary, WindowCommand } from "@runbooks/core/protocol"
import { type Launch, waitToOpen } from "../launch.ts"
import type { RecentChanges } from "../sessions/recent.ts"
import type { CliActions } from "./cliInstallDialogs.ts"
import { applicationMenu } from "./menu.ts"
import { menuEntries } from "./menuEntries.ts"
import { askToOpenRunbook, closeRunbook } from "./systemMenu.ts"

export interface ApplicationMenuOptions {
  readonly window: BrowserWindow
  readonly later: Queue.Enqueue<Launch>
  readonly openInBrowser: (url: string) => void
  readonly log: (line: string) => void
  readonly cli: CliActions
  readonly recents: Pick<RecentChanges, "onChange">
}

export const serveApplicationMenu = (
  options: ApplicationMenuOptions,
): Effect.Effect<void, never, Scope.Scope | EngineServed> =>
  Effect.gen(function* () {
    const { window, later, openInBrowser, log, cli, recents } = options
    const client = yield* makeInProcessClient("person")
    const run = yield* FiberSet.makeRuntimePromise()
    const reload = () => {
      if (!window.isDestroyed()) window.webContents.reload()
    }
    const close = () => void run(closeRunbook(client, { reload, log }))
    const openRunbook = () => void run(askToOpenRunbook(client, { window, dialog, later, log }))
    const send = (command: WindowCommand) =>
      void run(
        client
          .SendWindowCommand({ command })
          .pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                log(`Runbooks could not ask the window to run ${command}: ${error.message}`),
              ),
            ),
          ),
      )
    let recent: ReadonlyArray<SavedSessionSummary> = []
    const build = () => {
      const template = applicationMenu(
        menuEntries(
          process.platform,
          { openRunbook, closeRunbook: close, openInBrowser, ...cli },
          {
            recent,
            openRecent: ({ session, name }) =>
              waitToOpen(
                later,
                { session: { id: session, name }, startedIn: undefined, inPlace: true },
                log,
              ),
          },
        ),
        app.name,
        send,
      )
      Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }
    const oneAtATime = yield* Semaphore.make(1)
    const refresh = oneAtATime.withPermits(1)(
      client.ListSavedSessions().pipe(
        Effect.flatMap(({ sessions }) =>
          Effect.sync(() => {
            recent = recentSessionsOf(sessions)
            build()
          }),
        ),
        Effect.catch((error) =>
          Effect.sync(() =>
            log(`Runbooks could not list the recent sessions for its menu: ${errorMessage(error)}`),
          ),
        ),
      ),
    )
    build()
    yield* Effect.acquireRelease(
      Effect.sync(() => recents.onChange(() => void run(refresh))),
      (stop) => Effect.sync(stop),
    )
    void run(refresh)
  })
