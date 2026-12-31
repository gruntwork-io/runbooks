import path from "node:path"
import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron"
import { Effect, type Queue } from "effect"
import { RUNBOOK_EXTENSIONS } from "@runbooks/core/document/runbookFile"
import { errorMessage } from "@runbooks/core/errors/message"
import type { RunbookReloads } from "@runbooks/core/handlers"
import { DOCS_URL, type EngineClient, ISSUES_URL, shownSession } from "@runbooks/core/protocol"
import { type Launch, waitToOpen } from "../launch.ts"
import type { MenuEntry } from "./menu.ts"
import type { StopQuestion } from "./stopQuestion.ts"
import type { ZoomActions } from "./zoom.ts"

export interface SystemActions extends ZoomActions {
  readonly openRunbook: () => void
  readonly closeRunbook: () => void
  readonly reloadRunbook: (page: "cached" | "fresh") => void
  readonly openInBrowser: (url: string) => void
}

const PREFERENCES = {
  command: "preferences",
  item: { label: "Preferences…", accelerator: "CmdOrCtrl+," },
} as const

export function systemMenu(platform: NodeJS.Platform, actions: SystemActions): MenuEntry[] {
  const mac = platform === "darwin"
  const appMenu: MenuEntry[] = mac
    ? [
        { menu: "app", section: "about", item: { role: "about" } },
        { menu: "app", section: "settings", ...PREFERENCES },
        { menu: "app", section: "services", item: { role: "services" } },
        { menu: "app", section: "hide", item: { role: "hide" } },
        { menu: "app", section: "hide", item: { role: "hideOthers" } },
        { menu: "app", section: "hide", item: { role: "unhide" } },
        { menu: "app", section: "quit", item: { role: "quit" } },
      ]
    : []
  const filePreferences: MenuEntry[] = mac
    ? []
    : [{ menu: "File", section: "window", ...PREFERENCES }]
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
    ...filePreferences,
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
      item: {
        id: "find",
        label: "Find in Runbook…",
        accelerator: "CmdOrCtrl+F",
        registerAccelerator: false,
      },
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
    {
      menu: "View",
      section: "reload",
      item: {
        label: "Reload",
        accelerator: "CmdOrCtrl+R",
        click: () => actions.reloadRunbook("cached"),
      },
    },
    {
      menu: "View",
      section: "reload",
      item: {
        label: "Force Reload",
        accelerator: "Shift+CmdOrCtrl+R",
        click: () => actions.reloadRunbook("fresh"),
      },
    },
    { menu: "View", section: "reload", item: { role: "toggleDevTools" } },
    // No roles: an item with a role ignores its click, and zooms whichever page has the focus.
    {
      menu: "View",
      section: "zoom",
      item: { label: "Zoom In", accelerator: "CmdOrCtrl+Plus", click: () => actions.zoomIn() },
    },
    {
      menu: "View",
      section: "zoom",
      item: {
        label: "Zoom In",
        accelerator: "CmdOrCtrl+=",
        visible: false,
        click: () => actions.zoomIn(),
      },
    },
    {
      menu: "View",
      section: "zoom",
      item: { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: () => actions.zoomOut() },
    },
    {
      menu: "View",
      section: "zoom",
      item: { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: () => actions.actualSize() },
    },
    { menu: "View", section: "screen", item: { role: "togglefullscreen" } },
    ...windowMenu,
    {
      menu: "Help",
      section: "links",
      item: { label: "Documentation", click: () => actions.openInBrowser(DOCS_URL) },
    },
    {
      menu: "Help",
      section: "links",
      item: { label: "Report an Issue", click: () => actions.openInBrowser(ISSUES_URL) },
    },
  ]
}

export const closeRunbook = (
  client: EngineClient,
  {
    stopQuestion,
    reload,
    log,
  }: {
    readonly stopQuestion: StopQuestion
    readonly reload: () => void
    readonly log: (line: string) => void
  },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const asked = shownSession(yield* client.ListSessions())?.session
    if (asked === undefined) return
    if (!(yield* stopQuestion.mayStop(client, "close", asked))) return
    // Another can have taken its place on screen while the box was up.
    const onScreen = shownSession(yield* client.ListSessions())?.session === asked
    yield* client
      .CloseSession({ session: asked })
      .pipe(Effect.catchTag("UnknownSession", () => Effect.void))
    if (onScreen) reload()
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => log(`Runbooks could not close the runbook: ${error.message}`)),
    ),
  )

export const rereadShownRunbook = (
  client: EngineClient,
  reloads: Pick<RunbookReloads["Service"], "reload">,
  { reload, log }: { readonly reload: () => void; readonly log: (line: string) => void },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const shown = shownSession(yield* client.ListSessions())
    if (shown === undefined) return
    const reloaded = yield* reloads.reload(shown.session, "read", "reread")
    if (reloaded._tag === "Unreadable")
      log(`Runbooks could not read the runbook again: ${reloaded.message}`)
    else if (reloaded._tag === "Invalid")
      log(
        `Runbooks kept the runbook it had, as the one on disk has errors: ${reloaded.errors.map((error) => error.message).join(" ")}`,
      )
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => log(`Runbooks could not read the runbook again: ${errorMessage(error)}`)),
    ),
    Effect.ensuring(Effect.sync(reload)),
  )

export interface OpenRunbookOptions {
  readonly window: BrowserWindow
  readonly dialog: {
    readonly showOpenDialog: (
      window: BrowserWindow,
      options: OpenDialogOptions,
    ) => Promise<OpenDialogReturnValue>
  }
  readonly later: Queue.Enqueue<Launch>
  readonly log: (line: string) => void
}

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
          filters: [{ name: "Runbook files", extensions: [...RUNBOOK_EXTENSIONS] }],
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
