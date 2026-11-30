/**
 * Sets the application menu from every package's entries (`menuEntries`),
 * once the engine serves, with the system items' actions in main:
 *
 * - Open Runbook… asks for a runbook file or folder in the OS's dialog,
 *   starting in the shown runbook's folder, then opens it as a later
 *   launch does, in place of the runbook the window shows: the engine
 *   opens it and closes the one shown before, and main reloads the page,
 *   which shows it (`askToOpenRunbook`).
 * - Close Runbook closes the session the window shows, as the person,
 *   then reloads the page.
 * - An item with a window command sends it to the page, as the person
 *   (`SendWindowCommand`).
 */
import { app, type BrowserWindow, dialog, Menu } from "electron"
import { Effect, FiberSet, type Queue, type Scope } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed, WindowCommand } from "@runbooks/core/protocol"
import type { Launch } from "../launch.ts"
import type { CliActions } from "./cliInstallDialogs.ts"
import { applicationMenu } from "./menu.ts"
import { menuEntries } from "./menuEntries.ts"
import { askToOpenRunbook, closeShownSession } from "./systemMenu.ts"

export interface ApplicationMenuOptions {
  /** The app's window: the dialog's parent, and the page Close Runbook reloads. */
  readonly window: BrowserWindow
  /** The runbooks waiting to open, which Open Runbook… adds to. */
  readonly later: Queue.Enqueue<Launch>
  readonly openInBrowser: (url: string) => void
  /** Main's standard error, one line at a time. */
  readonly log: (line: string) => void
  /** Installing and uninstalling the `runbooks` command, as the window's buttons do. */
  readonly cli: CliActions
}

/** Sets the menu, whose actions run until the scope closes. */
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
    const closeRunbook = () =>
      void run(
        closeShownSession(client).pipe(
          Effect.flatMap((closed) => (closed ? Effect.sync(reload) : Effect.void)),
          Effect.catch((error) =>
            Effect.sync(() => log(`Runbooks could not close the runbook: ${error.message}`)),
          ),
        ),
      )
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
      menuEntries(process.platform, { openRunbook, closeRunbook, openInBrowser, ...cli }),
      app.name,
      send,
    )
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  })
