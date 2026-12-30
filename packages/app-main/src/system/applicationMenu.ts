import { app, type BrowserWindow, dialog, Menu } from "electron"
import { Effect, FiberSet, type Queue, type Scope } from "effect"
import { recentSessionsOf } from "@runbooks/core/domain/system/recentSessions"
import { RunbookReloads } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed, SavedSessionSummary, WindowCommand } from "@runbooks/core/protocol"
import type { Launch } from "../launch.ts"
import {
  keepRecentSessionsListed,
  openRecentSession,
  type RecentChanges,
} from "../sessions/recent.ts"
import type { CliActions } from "./cliInstallDialogs.ts"
import { applicationMenu } from "./menu.ts"
import { menuEntries } from "./menuEntries.ts"
import type { StopQuestion } from "./stopQuestion.ts"
import { askToOpenRunbook, closeRunbook, rereadShownRunbook } from "./systemMenu.ts"
import type { ZoomActions } from "./zoom.ts"

export interface ApplicationMenuOptions {
  readonly window: BrowserWindow
  /** Settles once the window has been shown. */
  readonly shown: Promise<void>
  readonly later: Queue.Enqueue<Launch>
  readonly stopQuestion: StopQuestion
  readonly openInBrowser: (url: string) => void
  readonly log: (line: string) => void
  readonly cli: CliActions
  readonly recents: Pick<RecentChanges, "onChange">
  readonly zoom: ZoomActions
}

export const runbookReloader = (
  window: BrowserWindow,
  log: (line: string) => void,
): Effect.Effect<
  (page: "cached" | "fresh") => void,
  never,
  Scope.Scope | EngineServed | RunbookReloads
> =>
  Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    const reloads = yield* RunbookReloads
    const run = yield* FiberSet.makeRuntimePromise()
    return (page) =>
      void run(
        rereadShownRunbook(client, reloads, {
          reload: () => {
            if (window.isDestroyed()) return
            if (page === "fresh") window.webContents.reloadIgnoringCache()
            else window.webContents.reload()
          },
          log,
        }),
      )
  })

export const serveApplicationMenu = (
  options: ApplicationMenuOptions,
): Effect.Effect<void, never, Scope.Scope | EngineServed | RunbookReloads> =>
  Effect.gen(function* () {
    const { window, shown, later, stopQuestion, openInBrowser, log, cli, recents, zoom } = options
    const client = yield* makeInProcessClient("person")
    const run = yield* FiberSet.makeRuntimePromise()
    const reload = () => {
      if (!window.isDestroyed()) window.webContents.reload()
    }
    const reloadRunbook = yield* runbookReloader(window, log)
    const close = () => void run(closeRunbook(client, { stopQuestion, reload, log }))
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
          { openRunbook, closeRunbook: close, reloadRunbook, openInBrowser, ...cli, ...zoom },
          {
            recent,
            openRecent: (target) =>
              void run(openRecentSession(client, target, { stopQuestion, later, log })),
          },
        ),
        app.name,
        send,
      )
      Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }
    build()
    yield* keepRecentSessionsListed(client, {
      shown,
      recents,
      log,
      listed: (sessions) => {
        recent = recentSessionsOf(sessions)
        build()
      },
    })
  })
