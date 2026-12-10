import { app, type BrowserWindow, dialog, Menu } from "electron"
import { Effect, FiberSet, type Queue, type Scope } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed, WindowCommand } from "@runbooks/core/protocol"
import type { Launch } from "../launch.ts"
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
}

export const serveApplicationMenu = (
  options: ApplicationMenuOptions,
): Effect.Effect<void, never, Scope.Scope | EngineServed> =>
  Effect.gen(function* () {
    const { window, later, openInBrowser, log, cli } = options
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
    const template = applicationMenu(
      menuEntries(process.platform, { openRunbook, closeRunbook: close, openInBrowser, ...cli }),
      app.name,
      send,
    )
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  })
