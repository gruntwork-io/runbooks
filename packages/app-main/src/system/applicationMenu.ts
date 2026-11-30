/**
 * Sets the application menu from the system package's entries and every
 * other package's (`menu.ts`), once the engine serves, with the system
 * items' actions in main:
 *
 * - Open Runbook… asks for a runbook file or folder in the OS's dialog,
 *   then opens it as a later launch does (`waitToOpen`), in place of the
 *   runbook the window shows: the engine opens it and closes the one shown
 *   before, and main reloads the page, which shows it. The welcome
 *   screen's Open Runbook (the `openRunbook` app command) runs the same
 *   `askToOpenRunbook`.
 * - Close Runbook closes the session the window shows, as the person,
 *   then reloads the page.
 * - An item with a window command sends it to the page, as the person
 *   (`SendWindowCommand`).
 */
import { app, type BrowserWindow, dialog, Menu } from "electron"
import { Effect, FiberSet, type Queue, type Scope } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed, WindowCommand } from "@runbooks/core/protocol"
import { type Launch, waitToOpen } from "../launch.ts"
import { applicationMenu, type MenuEntry } from "./menu.ts"
import { closeShownSession, systemMenu } from "./systemMenu.ts"

export interface ApplicationMenuOptions {
  /** The app's window: the dialog's parent, and the page Close Runbook reloads. */
  readonly window: BrowserWindow
  /** The runbooks waiting to open, which Open Runbook… adds to. */
  readonly later: Queue.Enqueue<Launch>
  readonly openInBrowser: (url: string) => void
  /** Main's standard error, one line at a time. */
  readonly log: (line: string) => void
  /** Every other package's entries, as main.ts collects them. */
  readonly entries: ReadonlyArray<MenuEntry>
}

/**
 * Asks for a runbook file or folder over `window`, and opens the one chosen
 * as a later launch does, in place of the runbook the window shows.
 */
export const askToOpenRunbook =
  ({ window, later, log }: Pick<ApplicationMenuOptions, "window" | "later" | "log">) =>
  (): void =>
    void dialog
      .showOpenDialog(window, {
        properties: ["openFile", "openDirectory"],
        filters: [
          { name: "Runbook files", extensions: ["mdx", "md"] },
          { name: "All Files", extensions: ["*"] },
        ],
      })
      .then(({ canceled, filePaths: [chosen] }) => {
        if (!canceled && chosen !== undefined)
          waitToOpen(later, { argument: chosen, startedIn: undefined, inPlace: true }, log)
      })
      .catch((error: unknown) =>
        log(`Runbooks could not ask for a runbook to open: ${errorMessage(error)}`),
      )

/** Sets the menu, whose actions run until the scope closes. */
export const serveApplicationMenu = (
  options: ApplicationMenuOptions,
): Effect.Effect<void, never, Scope.Scope | EngineServed> =>
  Effect.gen(function* () {
    const { window, later, openInBrowser, log, entries } = options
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
    const openRunbook = askToOpenRunbook({ window, later, log })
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
      [...systemMenu(process.platform, { openRunbook, closeRunbook, openInBrowser }), ...entries],
      app.name,
      send,
    )
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  })
