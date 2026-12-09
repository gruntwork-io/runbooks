/**
 * The system package's menu entries: the platform's standard items (the
 * app menu on macOS, editing, reload and zoom, the window's), File's Open
 * Runbook… and Close Runbook, Help's links, and the items the window runs,
 * macOS's Preferences…, File > Open from URL…, Edit > Find…, Find Next
 * and Find Previous and View > Command Palette…, each with today's id
 * and accelerator (electron/main/menu.ts). What an item does in main
 * comes in as `SystemActions`. Open Runbook…'s is `askToOpenRunbook`,
 * which the welcome screen's Open Runbook (the `openRunbook` app command)
 * runs too. Close Runbook's is `closeRunbook`, which the window's Header
 * menu and palette Close Runbook (the `closeRunbook` app command) run too.
 *
 * The window binds Cmd/Ctrl+K, F and G itself (packages/app-renderer/src:
 * app.tsx, find/commands.ts), so those items show the key without
 * registering it (`registerAccelerator`, which only Linux and Windows
 * read). On macOS the item keeps its key. That the key still runs once
 * there, not twice, is read from source, not seen on a Mac. Electron
 * v45.2.3's `PlatformHandleKeyboardEvent` (shell/browser/api/
 * electron_api_web_contents_mac.mm) gives the main menu only a Cmd key
 * the page left unhandled, and the window's handlers call preventDefault.
 * That such a key counts as handled is Chromium's, as Electron v45.2.3
 * builds it (content/browser/renderer_host/render_widget_host_impl.cc),
 * and is inferred: that file is not in Electron's repository.
 *
 * Only `import type` from electron, so bun tests it.
 */
import path from "node:path"
import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron"
import { Effect, type Queue } from "effect"
import type { RpcClientError } from "effect/rpc"
import { errorMessage } from "@runbooks/core/errors/message"
import {
  DOCS_URL,
  type EngineClient,
  type Forbidden,
  ISSUES_URL,
  shownSession,
  type UnknownSession,
} from "@runbooks/core/protocol"
import { type Launch, RUNBOOK_EXTENSIONS, waitToOpen } from "../launch.ts"
import type { MenuEntry } from "./menu.ts"

/** What the system package's items do in main. */
export interface SystemActions {
  /** Asks for a runbook file or folder, and opens it in place of the one the window shows. */
  readonly openRunbook: () => void
  /** Closes the runbook the window shows. */
  readonly closeRunbook: () => void
  /** Opens an http or https URL in the browser. */
  readonly openInBrowser: (url: string) => void
}

/** The system package's entries on `platform`. */
export function systemMenu(platform: NodeJS.Platform, actions: SystemActions): MenuEntry[] {
  const mac = platform === "darwin"
  const appMenu: MenuEntry[] = mac
    ? [
        { menu: "app", section: "about", item: { role: "about" } },
        // Today's has no Preferences… on Linux and Windows, nor an id for it.
        {
          menu: "app",
          section: "settings",
          command: "preferences",
          item: { label: "Preferences…", accelerator: "CmdOrCtrl+," },
        },
        { menu: "app", section: "services", item: { role: "services" } },
        { menu: "app", section: "hide", item: { role: "hide" } },
        { menu: "app", section: "hide", item: { role: "hideOthers" } },
        { menu: "app", section: "hide", item: { role: "unhide" } },
        { menu: "app", section: "quit", item: { role: "quit" } },
      ]
    : []
  const windowMenu: MenuEntry[] = mac
    ? [
        { menu: "Window", section: "arrange", item: { role: "minimize" } },
        { menu: "Window", section: "arrange", item: { role: "zoom" } },
        { menu: "Window", section: "front", item: { role: "front" } },
        { menu: "Window", section: "windows", item: { role: "window" } },
      ]
    : [
        { menu: "Window", section: "arrange", item: { role: "minimize" } },
        { menu: "Window", section: "arrange", item: { role: "close" } },
      ]
  return [
    ...appMenu,
    {
      menu: "File",
      section: "open",
      item: { label: "Open Runbook…", accelerator: "CmdOrCtrl+O", click: actions.openRunbook },
    },
    {
      menu: "File",
      section: "open",
      command: "openFromUrl",
      item: { label: "Open from URL…", accelerator: "CmdOrCtrl+Shift+O" },
    },
    {
      menu: "File",
      section: "close",
      item: {
        label: "Close Runbook",
        accelerator: "CmdOrCtrl+Shift+W",
        click: actions.closeRunbook,
      },
    },
    // macOS keeps an app with no window running; elsewhere File ends with Quit.
    { menu: "File", section: "window", item: mac ? { role: "close" } : { role: "quit" } },
    { menu: "Edit", section: "history", item: { role: "undo" } },
    { menu: "Edit", section: "history", item: { role: "redo" } },
    { menu: "Edit", section: "clipboard", item: { role: "cut" } },
    { menu: "Edit", section: "clipboard", item: { role: "copy" } },
    { menu: "Edit", section: "clipboard", item: { role: "paste" } },
    { menu: "Edit", section: "select", item: { role: "selectAll" } },
    {
      menu: "Edit",
      section: "find",
      command: "find",
      item: { id: "find", label: "Find…", accelerator: "CmdOrCtrl+F", registerAccelerator: false },
    },
    {
      menu: "Edit",
      section: "find",
      command: "findNext",
      item: {
        id: "find-next",
        label: "Find Next",
        accelerator: "CmdOrCtrl+G",
        registerAccelerator: false,
      },
    },
    {
      menu: "Edit",
      section: "find",
      command: "findPrevious",
      item: {
        id: "find-previous",
        label: "Find Previous",
        accelerator: "Shift+CmdOrCtrl+G",
        registerAccelerator: false,
      },
    },
    {
      menu: "View",
      section: "palette",
      command: "commandPalette",
      item: {
        id: "command-palette",
        label: "Command Palette…",
        accelerator: "CmdOrCtrl+K",
        registerAccelerator: false,
      },
    },
    // The page shows the session the engine lists last, so a reload keeps the runbook.
    { menu: "View", section: "reload", item: { role: "reload" } },
    { menu: "View", section: "reload", item: { role: "forceReload" } },
    { menu: "View", section: "reload", item: { role: "toggleDevTools" } },
    { menu: "View", section: "zoom", item: { role: "zoomIn" } },
    { menu: "View", section: "zoom", item: { role: "zoomOut" } },
    { menu: "View", section: "zoom", item: { role: "resetZoom" } },
    { menu: "View", section: "screen", item: { role: "togglefullscreen" } },
    ...windowMenu,
    {
      menu: "Help",
      section: "links",
      item: { label: "Learn More", click: () => actions.openInBrowser(DOCS_URL) },
    },
    {
      menu: "Help",
      section: "links",
      item: { label: "Report Issue", click: () => actions.openInBrowser(ISSUES_URL) },
    },
  ]
}

/**
 * Closes the session the window shows, the last listed of a person's
 * (`shownSession`), as a person. An agent's sessions stay open. Succeeds
 * with whether one was open to close.
 */
export const closeShownSession = (
  client: EngineClient,
): Effect.Effect<boolean, UnknownSession | Forbidden | RpcClientError.RpcClientError> =>
  Effect.gen(function* () {
    const shown = shownSession(yield* client.ListSessions())
    if (shown === undefined) return false
    yield* client.CloseSession({ session: shown.session })
    return true
  })

/**
 * Close Runbook, from File's item and the window's (the `closeRunbook` app
 * command): closes the session the window shows (`closeShownSession`),
 * then reloads the page, which shows what is still open. Why it closed
 * none goes to `log`.
 */
export const closeRunbook = (
  client: EngineClient,
  { reload, log }: { readonly reload: () => void; readonly log: (line: string) => void },
): Effect.Effect<void> =>
  closeShownSession(client).pipe(
    Effect.flatMap((closed) => (closed ? Effect.sync(reload) : Effect.void)),
    Effect.catch((error) =>
      Effect.sync(() => log(`Runbooks could not close the runbook: ${error.message}`)),
    ),
  )

/** What Open Runbook… asks in, and opens with. */
export interface OpenRunbookOptions {
  /** The app's window: the dialog's parent. */
  readonly window: BrowserWindow
  readonly dialog: {
    readonly showOpenDialog: (
      window: BrowserWindow,
      options: OpenDialogOptions,
    ) => Promise<OpenDialogReturnValue>
  }
  /** The runbooks waiting to open, which the one chosen joins. */
  readonly later: Queue.Enqueue<Launch>
  /** Main's standard error, one line at a time. */
  readonly log: (line: string) => void
}

/**
 * Asks for a runbook file or folder in the OS's dialog over `window`, and
 * opens the one chosen as a later launch does (`waitToOpen`), in place of
 * the runbook the window shows. The dialog starts in the shown runbook's
 * folder, as today's (electron/main/menu.ts:38), and in the OS's own when
 * none is shown: `client`, a person's, lists the sessions `shownSession`
 * finds it in. Cancelled, it does nothing. Why it could not ask goes to
 * `log`.
 */
export const askToOpenRunbook = (
  client: EngineClient,
  { window, dialog, later, log }: OpenRunbookOptions,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const shown = shownSession(yield* client.ListSessions())
    const { canceled, filePaths } = yield* Effect.tryPromise({
      try: () =>
        dialog.showOpenDialog(window, {
          properties: ["openFile", "openDirectory"],
          ...(shown === undefined ? {} : { defaultPath: path.dirname(shown.path) }),
          filters: [
            { name: "Runbook files", extensions: [...RUNBOOK_EXTENSIONS] },
            { name: "All Files", extensions: ["*"] },
          ],
        }),
      catch: (cause) => cause,
    })
    const chosen = filePaths[0]
    if (!canceled && chosen !== undefined)
      waitToOpen(later, { argument: chosen, startedIn: undefined, inPlace: true }, log)
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() =>
        log(`Runbooks could not ask for a runbook to open: ${errorMessage(error)}`),
      ),
    ),
  )
