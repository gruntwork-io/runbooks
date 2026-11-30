/**
 * The system package's menu entries: the platform's standard items (the
 * app menu on macOS, editing, reload and zoom, the window's), File's Open
 * Runbook… and Close Runbook, Help's links, and the items the window runs,
 * macOS's Preferences…, File > Open from URL…, Edit > Find…, Find Next
 * and Find Previous and View > Command Palette…, each with today's id
 * and accelerator (electron/main/menu.ts). What an item does in main
 * comes in as `SystemActions`; what it does in the engine is
 * `closeShownSession`.
 *
 * The window binds Cmd/Ctrl+K, F and G itself (packages/app-renderer/src:
 * app.tsx, find/commands.ts), so those items show the key without
 * registering it (`registerAccelerator`, which only Linux and Windows
 * read).
 *
 * Only `import type` from electron, so bun tests it.
 */
import { Effect } from "effect"
import type { RpcClientError } from "effect/rpc"
import {
  DOCS_URL,
  type EngineClient,
  type Forbidden,
  ISSUES_URL,
  shownSession,
  type UnknownSession,
} from "@runbooks/core/protocol"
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
    // The page shows the session the engine opened last, so a reload keeps the runbook.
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
 * Closes the session the window shows, the one a person opened last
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
