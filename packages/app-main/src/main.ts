/**
 * The app's Electron main process. It opens one window, secure by
 * default:
 *
 * - The window is sandboxed and context-isolated, runs no Node, and keeps
 *   web security on. Its preload gives the page the engine bridge and
 *   nothing else (`preload.ts`).
 * - Its session is a partition kept in memory, so the window writes no
 *   storage, cookies or cache to disk. The session denies every permission.
 * - Its page comes from `runbooks-app://window/`, a scheme of its own that
 *   only the window's session serves, from the renderer's build and nothing
 *   outside it (`pageScheme.ts`), so the page's origin is its own.
 * - An open runbook's images and media come from
 *   `runbook-asset://<session id>/`, which the window's session serves from
 *   that runbook's assets/ folder through the path guard (`runbookAssets.ts`).
 * - Its page gets a Content-Security-Policy response header from here, where
 *   the page can't loosen it: no 'unsafe-eval', and no inline script or style
 *   (`contentSecurityPolicy.ts`).
 * - A page a block's view embeds runs in a `<webview>` guest, not a frame of
 *   the window's page: main vets each one before it attaches and hardens it
 *   once it exists, in one of two embed partitions, a runbook's assets/ or
 *   the web (`embeds.ts`). Only the local one serves a runbook's assets to
 *   a guest, and only it types a page, a stylesheet or a script. The
 *   window's policy is the same: a guest is a page of its own.
 * - It never navigates away from its page and opens no other window. Its
 *   page may load itself again (`isPageUrl`). A link to an http or https
 *   page opens in the browser instead, and a mailto link in the mail app:
 *   the links the window's walk makes clickable.
 *
 * Unpackaged, with ELECTRON_RENDERER_URL set (`electron-vite dev`), it loads
 * that dev server's page, under the same CSP plus the scripts and styles the
 * dev server tags and its socket. Vite's client reloads that page for a full
 * reload, as after a change it can't hot-swap or once the server is back
 * after its socket closed.
 *
 * It hosts the engine (`engine.ts`), which keeps its files in the user data
 * folder, and reads the process's environment once, here, for its runs.
 * The engine encrypts what it saves of a session with Electron's
 * safeStorage (`sessionCipher.ts`). Its credential blocks sign in through
 * the vendored plugins (`appPlugins`). Unpackaged, with
 * RUNBOOKS_FAKE_CREDENTIALS=1, they sign in against the fake providers
 * instead (`fakeCredentialsOn`); with
 * RUNBOOKS_TEST_INSECURE_SESSION_KEY=1, where Linux has no secret service,
 * it saves sessions with Chromium's hardcoded key (`insecureSessionKeyOn`).
 * The engine serves the window's page over IPC (`ipcServer.ts`), and only
 * it.
 * A runbook given on the command line is opened first (`launch.ts`), in
 * the watch mode its flags ask for: `--watch`, with or without
 * `--disable-live-file-reload` (`watchModeOf`). One a
 * URL names is cloned into the clones folder in the user data folder
 * (`remoteRunbook.ts`), which main empties when the app starts and when it
 * quits. File > Open from URL… clones the one the window sends there too,
 * and opens it as File > Open Runbook… does (`remoteRunbooksLayer`). So
 * does a runbook file or folder dropped onto the window, whose path the
 * preload sends (`followDropped`).
 *
 * A second launch on the same user data folder quits at once. The first
 * focuses its window, and opens the runbook the second names, if any, from
 * the folder the second started in. Once the session the window shows is
 * another, main reloads the page, which shows the session the engine lists
 * last. A file macOS opens with
 * the app (`open-file`: a double-click in Finder, Open With) is one launch
 * more, as a path on the command line is (`makeFileLaunches`): on a cold
 * start it opens in place of a session the app would resume, and in a
 * running app it opens as a second launch's runbook does.
 *
 * Quitting stops the engine first: its sessions close, and a script still
 * running is sent SIGTERM. The app exits once each such script has ended
 * or had its grace (`stopsEnded`), and at most `QUIT_DEADLINE` after the
 * quit. Electron would exit at once, and the spawner's exit hook would
 * SIGKILL the scripts mid-cleanup.
 */
import path from "node:path"
import tls from "node:tls"
import { pathToFileURL } from "node:url"
import {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  net,
  protocol,
  safeStorage,
  type Session,
  session,
  shell,
} from "electron"
import { Cause, Effect, Fiber, FiberSet, Layer, type Scope, Semaphore } from "effect"
// CommonJS, whose `autoUpdater` is a getter that makes the updater: read
// only in a packaged app (system/updater.ts).
import electronUpdater from "electron-updater"
import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"
import { coldReadSystemPems } from "@runbooks/core/domain/tls/system-ca"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  ChildProcessSpawnerLive,
  stopsEnded,
} from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { GitHubHttpClientLive } from "@runbooks/platform-node/layers/GitHubHttpClient"
import { GitLabHttpClientLive } from "@runbooks/platform-node/layers/GitLabHttpClient"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { ProcessEnvironmentLive } from "@runbooks/platform-node/layers/ProcessEnvironment"
import { VcsCredentialsLive } from "@runbooks/platform-node/layers/VcsCredentialsLive"
import { APP_USER_DATA, TEST_PORT_VARIABLE } from "@runbooks/platform-node/mcp/contract"
import { contentSecurityPolicy } from "./contentSecurityPolicy.ts"
import {
  type EmbedPartition,
  hardenEmbedGuest,
  installEmbedSession,
  LOCAL_EMBED_PARTITION,
  vetAttach,
  WEB_EMBED_PARTITION,
} from "./embeds.ts"
import { appEngine, FAKE_CREDENTIALS, fakeCredentialsOn } from "./engine.ts"
import { agentPort, serveAgentAccess } from "./agentAccess.ts"
import { makeIpcServerProtocol } from "./ipcServer.ts"
import {
  firstLaunchNotice,
  launchOf,
  laterLaunch,
  followDropped,
  makeFileLaunches,
  makeLaterLaunches,
  oneBoxAtATime,
  remoteRunbooksLayer,
  serveLaunch,
  waitToOpen,
  watchModeOf,
} from "./launch.ts"
import { allowLogDownloads, pageOrigin } from "./logs/downloads.ts"
import { APP_PAGE, isPageUrl, pageFile } from "./pageScheme.ts"
import { grants } from "./clipboardPermission.ts"
import { notFound } from "./pathGuard.ts"
import { clonesFolder, removeClones } from "./remoteRunbook.ts"
import {
  pageAssetType,
  serveRunbookAsset,
  sessionRunbook,
  windowAssetType,
} from "./runbookAssets.ts"
import { PAGE_SCHEME } from "./schemes.ts"
import { INSECURE_SESSION_KEY, insecureSessionKeyOn, safeStorageCipher } from "./sessionCipher.ts"
import { serveAppCommands } from "./system/appCommands.ts"
import { serveApplicationMenu } from "./system/applicationMenu.ts"
import { cliActions } from "./system/cliInstallDialogs.ts"
import { dialogPathPicker } from "./system/pathPicker.ts"
import { chooseCustomCa } from "./system/customCaChoice.ts"
import { askToOpenRunbook, closeRunbook } from "./system/systemMenu.ts"
import { makeLivePath, populateShellEnv } from "./system/shellEnvironment.ts"
import { followWindowColors, serveTheme, windowFrame } from "./system/theme.ts"
import { BUNDLE_FILE, makeMainTrust, serveCustomCa } from "./system/trust.ts"
import { removeTodaysSessions } from "./system/todaysSessions.ts"
import { startUpdater } from "./system/updater.ts"
import { appBoilerplate } from "./vendoredBoilerplate.ts"
import { appTrash, testTrashFolderOn } from "./sessions/trash.ts"
import { desktopFolders } from "./sessions/launchFolder.ts"
import { appPlugins } from "./vendoredPlugins.ts"

/** The repository's version, set by the build (electron.vite.app.config.ts). */
declare const __RUNBOOKS_VERSION__: string

/** The window's session. A partition without the `persist:` prefix is kept in memory. */
const PARTITION = "window"

/** The renderer's build: electron-vite writes main/, preload/ and renderer/ side by side. */
const RENDERER = path.join(import.meta.dirname, "../renderer")

/** The window's preload, built as CommonJS for the sandbox. */
const PRELOAD = path.join(import.meta.dirname, "../preload/index.cjs")
/** The preload of a guest that shows a page in a runbook's assets/: the relay (`embedPreload.ts`). */
const EMBED_PRELOAD = path.join(import.meta.dirname, "../preload/embed.cjs")

/** What the app vendors: beside app.asar in a packaged app, else the repository's resources/. */
const RESOURCES = app.isPackaged
  ? process.resourcesPath
  : path.join(import.meta.dirname, "../../resources")

/** The vendored boilerplate. The WASM's worker is built beside main. */
const BOILERPLATE = appBoilerplate(
  RESOURCES,
  process.platform,
  app.isPackaged,
  path.join(import.meta.dirname, "wasmWorker.js"),
)

// The app's user data folder, in the OS's app data folder: APP_USER_DATA,
// today's app's folder too. A user who updates keeps today's settings,
// which the app imports from it until it has settings of its own, and
// the app keeps its own sessions there, apart from today's (`LAYOUT_FOLDER`),
// which a packaged app removes (`removeTodaysSessions`). An app Electron
// starts from a file, as electron-vite and Playwright start this one, is
// named "Electron", and every such app would share that name's folder.
// `--user-data-dir` still chooses another, as `just dev` does.
if (!app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", path.join(app.getPath("appData"), APP_USER_DATA))
}

/** Where main clones the runbooks URLs name. */
const clones = clonesFolder(app.getPath("userData"))

/**
 * What cloning a URL's runbook takes beside the file system: git, the
 * user's credentials for the host, and the process's environment.
 */
const RemoteLive = Layer.mergeAll(
  GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
  ChildProcessSpawnerLive,
  ProcessEnvironmentLive,
  VcsCredentialsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeFileSystemLive,
        ChildProcessSpawnerLive,
        ProcessEnvironmentLive,
        GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
        GitHubHttpClientLive,
        GitLabHttpClientLive,
      ),
    ),
  ),
)

/** Removes the clones folder, saying so on standard error when it can't. */
const removeClonesFolder = removeClones(clones).pipe(
  Effect.catch((failure) =>
    Effect.sync(() =>
      console.error(
        `Runbooks could not remove the runbooks it cloned in ${clones}:`,
        failure.cause,
      ),
    ),
  ),
  Effect.provide(NodeFileSystemLive),
)

/**
 * Removes the saved sessions of the version before, in the background of the
 * engine's scope, once the window's first load has settled, which `loaded`
 * says: the removal of thousands of files holds up the other file reads the
 * launch waits for. The fork returns at once, so a load that never settles holds up
 * nothing: the folder stays for the next start.
 */
const removeTodaysSessionsAfter = (loaded: Effect.Effect<void>) =>
  Effect.forkScoped(
    removeTodaysSessions({
      userData: app.getPath("userData"),
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
      loaded,
      log: (line) => console.warn(line),
    }),
  )

// Before the app is ready, and in one call: Electron allows only one.
//
// A runbook's assets are standard, so a <video> or <audio> can seek: a seek
// past what the first response delivered makes Chromium's media loader send
// a second range request, which fails for a non-standard scheme with
// PIPELINE_ERROR_READ. `stream` tells media elements to expect a streamed
// body; without it the old app's media failed with "Format error" before it
// answered range requests. Both secure, so neither is mixed content.
protocol.registerSchemesAsPrivileged([
  { scheme: PAGE_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: ASSET_SCHEME, privileges: { standard: true, secure: true, stream: true } },
])

/**
 * One app per user data folder, whose lock Chromium keeps in it. A second
 * launch on the folder hands its arguments and folder to the first and
 * quits. The first focuses its window, and puts the runbook they name, if
 * any, in line to open (`launch.ts`). One that names none resumes the
 * session last launched from its folder, if it has one.
 */
const firstInstance = app.requestSingleInstanceLock()
if (!firstInstance) app.quit()

/** Whether this is an unpackaged run, and the folders the desktop starts the app in. */
const launchContext = { defaultApp: process.defaultApp === true, desktop: desktopFolders() }

/** The runbooks later launches name, waiting to open. */
const laterLaunches = Effect.runSync(makeLaterLaunches())

/**
 * The first launch, which opens the runbook the command line names or, naming
 * none, resumes a session, and the files the OS asks the app to open.
 */
const fileLaunches = makeFileLaunches(
  launchOf(process.argv, startedIn(), launchContext),
  laterLaunches,
  (line) => console.error(line),
)

/** Why the first launch did not open, for the window to take. */
const firstLaunch = firstLaunchNotice()

app.on("second-instance", (_event, argv, workingDirectory) => {
  focusWindow()
  const later = laterLaunch(argv, workingDirectory, launchContext)
  if (later !== undefined) waitToOpen(laterLaunches, later, (line) => console.error(line))
})

// macOS gives a file opened with the app as this event, not as an argument,
// and a cold start gets it before the app is ready: listening here, before
// anything awaits, hears it. The other platforms never emit it.
app.on("open-file", (event, file) => {
  event.preventDefault()
  focusWindow()
  fileLaunches.openFile(file)
})

// A desktop launch's scripts get the login shell profile's variables and
// PATH: merged into process.env before anything below reads it. Not in a
// second instance, which only hands its runbook to the first and quits.
if (firstInstance)
  populateShellEnv({
    platform: process.platform,
    env: process.env,
    log: (line) => console.warn(line),
  })
/** The login shell's PATH, read again each time the window comes to the front, and for a run that asks. */
const livePath = makeLivePath({
  platform: process.platform,
  env: process.env,
  log: (line) => console.warn(line),
})

const processEnvironment: Record<string, string> = {}
for (const [name, value] of Object.entries(process.env))
  if (value !== undefined) processEnvironment[name] = value

// appEngine decides it from `packaged`; this only says so.
if (fakeCredentialsOn(app.isPackaged, processEnvironment))
  console.warn(
    `${FAKE_CREDENTIALS}=1: credential blocks sign in against the fake providers, not AWS or any other.`,
  )

if (!app.isPackaged && processEnvironment[TEST_PORT_VARIABLE] !== undefined)
  console.warn(
    `${TEST_PORT_VARIABLE}=${processEnvironment[TEST_PORT_VARIABLE]}: while agent access is on, the app listens for agents on port ${agentPort(false, processEnvironment)}.`,
  )

/** Whether sessions may be encrypted with Linux's hardcoded key: never in a packaged app. */
const insecureKey = insecureSessionKeyOn(app.isPackaged, processEnvironment)
if (insecureKey)
  console.warn(
    `${INSECURE_SESSION_KEY}=1: where Linux has no secret service, sessions are encrypted with the key Chromium hardcodes, which protects nothing.`,
  )

// Electron answers a server that asks for a client certificate with the
// first one in the OS store, which identifies the user to that server.
app.on("select-client-certificate", (event, _contents, _url, _certificates, callback) => {
  event.preventDefault()
  callback()
})

app.on("window-all-closed", () => app.quit())

/**
 * How long a quit waits for the engine to stop and its scripts' grace (the
 * spawner's 5 seconds) before the app exits anyway.
 */
const QUIT_DEADLINE = "10 seconds"

/** The engine's fiber, from when the app is ready. */
let engine: Fiber.Fiber<void> | undefined
let quitting: "no" | "stopping the engine" | "stopped" = "no"

/**
 * What answers `runbook-asset:` requests while the engine serves them
 * (`serveRunbookAssets`), each typed by the asking session's `typeOf`: the
 * window's (`windowAssetType`) or the local embed partition's
 * (`pageAssetType`), which alone types a page, a stylesheet or a script.
 * Before and after, no session is open, so each session answers a 404.
 */
let assetServer:
  | ((request: Request, typeOf: (file: string) => string) => Promise<Response>)
  | undefined

/** A session's `runbook-asset:` handler: `assetServer`, typed by `typeOf`, or a 404 while none serves. */
const assetHandler =
  (typeOf: (file: string) => string) =>
  (request: Request): Promise<Response> =>
    assetServer === undefined ? Promise.resolve(notFound()) : assetServer(request, typeOf)

app.on("will-quit", (event) => {
  if (engine === undefined || quitting === "stopped") return
  event.preventDefault()
  if (quitting === "stopping the engine") return
  quitting = "stopping the engine"
  Effect.runFork(
    Fiber.interrupt(engine).pipe(
      Effect.andThen(stopsEnded),
      // Only once no script runs: one may still read its runbook's folder.
      Effect.andThen(removeClonesFolder),
      Effect.timeoutOption(QUIT_DEADLINE),
      Effect.ensuring(
        Effect.sync(() => {
          quitting = "stopped"
          // On a later turn: an engine with nothing to stop is done before
          // will-quit's handlers return, and Electron drops a quit made
          // while they run.
          setImmediate(() => app.quit())
        }),
      ),
    ),
  )
})

if (firstInstance)
  app
    .whenReady()
    .then(() => {
      const devServerUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
      const devServer = devServerUrl === undefined ? undefined : new URL(devServerUrl)
      const page = devServer ?? APP_PAGE
      // Before any TLS connection, and before the engine starts its runs.
      const trust = makeMainTrust({
        bundle: path.join(app.getPath("userData"), BUNDLE_FILE),
        tls,
        env: process.env,
        log: (line) => console.warn(line),
        // The app's own binary as Node: ELECTRON_RUN_AS_NODE, which the RunAsNode fuse allows.
        coldRead: (store) =>
          coldReadSystemPems(process.execPath, store).pipe(
            Effect.provide(Layer.mergeAll(ChildProcessSpawnerLive, ProcessEnvironmentLive)),
          ),
      })
      openEmbedSessions()
      const appWindow = openWindow(devServer)
      appWindow.on("focus", livePath.refresh)
      followDropped(appWindow.webContents, page, laterLaunches, (line) => console.error(line))
      startUpdater({
        packaged: app.isPackaged,
        updater: () => electronUpdater.autoUpdater,
        dialog,
        log: (line) => console.warn(line),
      })
      /** Installing and uninstalling the `runbooks` command, from the menu and the window alike. */
      const cliDialogs = {
        host: {
          platform: process.platform,
          execPath: process.execPath,
          isPackaged: app.isPackaged,
          env: process.env,
        },
        dialog,
        log: (line: string) => console.error(line),
      }
      const cli = cliActions(cliDialogs)
      /**
       * The custom CA the settings name, trusted; and the app commands the
       * window sends, run with the menu's actions.
       */
      const serveTrust = Effect.gen(function* () {
        yield* serveCustomCa(trust, (line) => console.warn(line))
        const run = yield* FiberSet.makeRuntimePromise<EngineServed | FileSystem>()
        const person = yield* makeInProcessClient("person")
        yield* serveAppCommands(
          {
            chooseCustomCa: () =>
              void run(Effect.scoped(chooseCustomCa({ window: appWindow, dialog, trust }))),
            openRunbook: () =>
              void run(
                askToOpenRunbook(person, {
                  window: appWindow,
                  dialog,
                  later: laterLaunches,
                  log: (line) => console.error(line),
                }),
              ),
            // The window's Close Runbook, as File > Close Runbook runs it.
            closeRunbook: () =>
              void run(
                closeRunbook(person, {
                  reload: () => {
                    if (!appWindow.isDestroyed()) appWindow.webContents.reload()
                  },
                  log: (line) => console.error(line),
                }),
              ),
            ...cli.actions,
          },
          (line) => console.error(line),
        )
      })
      engine = Effect.runFork(
        Effect.gen(function* () {
          // Listening before the page loads, so its first message is heard.
          const ipcProtocol = yield* makeIpcServerProtocol({
            contents: appWindow.webContents,
            page,
            log: (line) => console.warn(line),
          })
          // Settled once the first load has finished or failed (loadURL rejects on did-fail-load).
          const firstLoad = appWindow.loadURL(page.href).then(
            () => undefined,
            (error: unknown) => console.error("The window could not load its page:", error),
          )
          // Clones an earlier run left, as a crash or a quit past its deadline
          // does. The single-instance lock keeps every other app off them.
          yield* removeClonesFolder
          // The page asks for an asset only once the engine has answered it,
          // and serveLaunch answers it only once the engine serves assets.
          return yield* Effect.andThen(
            Effect.andThen(
              Effect.andThen(
                Effect.andThen(
                  Effect.andThen(
                    Effect.andThen(
                      removeTodaysSessionsAfter(Effect.promise(() => firstLoad)),
                      serveRunbookAssets,
                    ),
                    serveTheme(nativeTheme),
                  ),
                  serveTrust,
                ),
                serveApplicationMenu({
                  window: appWindow,
                  later: laterLaunches,
                  openInBrowser,
                  log: (line) => console.error(line),
                  cli: cli.actions,
                }),
              ),
              serveAgentAccess({
                userData: app.getPath("userData"),
                version: __RUNBOOKS_VERSION__,
                port: agentPort(app.isPackaged, processEnvironment),
                log: (line) => console.warn(line),
              }),
            ),
            serveLaunch(ipcProtocol, {
              takeFirst: fileLaunches.takeFirst,
              later: laterLaunches,
              watch: watchModeOf(process.argv),
              clones,
              log: (line) => console.error(line),
              // The page shows the session the engine lists last.
              show: () => {
                if (!appWindow.isDestroyed()) appWindow.webContents.reload()
              },
              // The window says it over the welcome screen: no box can show before the page does.
              keepFirst: firstLaunch.keep,
              // A box on the window, as File > Custom CA Certificate… says it refused a file, one at a time.
              tell: oneBoxAtATime((notice) =>
                appWindow.isDestroyed()
                  ? Promise.resolve()
                  : dialog
                      .showMessageBox(appWindow, notice)
                      .catch((error: unknown) =>
                        console.error(
                          "The window could not show why a runbook did not open:",
                          error,
                        ),
                      ),
              ),
            }),
          ).pipe(
            Effect.scoped,
            Effect.provide(
              Layer.mergeAll(
                appEngine({
                  userData: app.getPath("userData"),
                  legacySettings: app.getPath("userData"),
                  appVersion: __RUNBOOKS_VERSION__,
                  processEnvironment,
                  liveEnvironment: {
                    // Main's custom CA variables, and PATH as the login shell has it now.
                    now: Effect.map(
                      Effect.all([trust.runEnvironment, livePath.runEnvironment]),
                      ([caBundle, loginPath]) => ({ ...caBundle, ...loginPath }),
                    ),
                    freshPath: livePath.freshPath,
                    // What the window's notice says of them.
                    reads: livePath.reads,
                  },
                  // What the Custom CA Certificate dialog shows: what main trusts.
                  customCa: trust.changes,
                  // Check again, and a certificate failure, read the OS trust store again.
                  systemTrust: trust,
                  packaged: app.isPackaged,
                  plugins: appPlugins(RESOURCES, app.isPackaged),
                  boilerplate: BOILERPLATE.cli,
                  boilerplateWasm: BOILERPLATE.wasm,
                  // A person's preview is read in a worker built beside main.
                  previewParserWorker: path.join(import.meta.dirname, "previewParserWorker.js"),
                  sessionCipher: safeStorageCipher(safeStorage, {
                    platform: process.platform,
                    insecureKey,
                  }),
                  trash: appTrash(
                    (item) => shell.trashItem(item),
                    testTrashFolderOn(app.isPackaged, processEnvironment),
                  ),
                  // The welcome screen's Install command line tool: the menu's install, answering why it couldn't.
                  cliInstaller: cli.installer,
                  // A form's Browse…: the OS's dialog over the window, for the person to pick a path.
                  pathPicker: dialogPathPicker({ window: appWindow, dialog }),
                  // Why the app's own launch did not open, which the window takes once.
                  firstLaunch: firstLaunch.service,
                  // File > Open from URL…'s clone, opened in place of the shown runbook.
                  remoteRunbooks: remoteRunbooksLayer({
                    later: laterLaunches,
                    clones,
                    log: (line) => console.error(line),
                  }).pipe(Layer.provide(Layer.mergeAll(NodeFileSystemLive, RemoteLive))),
                }),
                NodeFileSystemLive,
                RemoteLive,
              ),
            ),
          )
        }).pipe(
          Effect.scoped,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.sync(() => console.error("The engine stopped:", Cause.pretty(cause))),
          ),
        ),
      )
    })
    .catch((error: unknown) => {
      console.error("The app could not open its window:", error)
      app.exit(1)
    })

/** Brings the app's window to the front, restored if it is minimized. */
function focusWindow(): void {
  const [appWindow] = BrowserWindow.getAllWindows()
  if (appWindow === undefined) return
  if (appWindow.isMinimized()) appWindow.restore()
  appWindow.focus()
}

/** The folder the app was started in, which `process.cwd()` can't read once it is deleted. */
function startedIn(): string | undefined {
  try {
    return process.cwd()
  } catch {
    return undefined
  }
}

/** Opens the window, which loads no page yet, for the build's page or the dev server's at `devServer`. */
function openWindow(devServer: URL | undefined): BrowserWindow {
  const windowSession = session.fromPartition(PARTITION)
  // Every permission refused but the page's own clipboard write (clipboardPermission.ts).
  const page = devServer ?? APP_PAGE
  windowSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(grants(permission, details.requestingUrl, page)),
  )
  windowSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    grants(permission, requestingOrigin, page),
  )
  // Downloads only the logs the page saves, where the person chooses (logs/downloads.ts).
  allowLogDownloads(windowSession, pageOrigin(page))
  const policy = contentSecurityPolicy(devServer)
  windowSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [policy] },
    })
  })
  windowSession.protocol.handle(PAGE_SCHEME, servePage)
  // Before the page loads, while the engine starts: Electron gives a frame a
  // loader for each scheme its session handles as the frame commits its
  // page, and none for a scheme handled after (RegisterURLLoaderFactories
  // in Electron's shell/browser/protocol_registry.cc).
  windowSession.protocol.handle(ASSET_SCHEME, assetHandler(windowAssetType))

  const appWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    // Nothing narrower is supported: the layouts for a page narrower than
    // 1024px, such as the title bar's below 768px (app-renderer/src/app.css),
    // show only when the page is zoomed in.
    minWidth: 1024,
    minHeight: 600,
    // Hidden until its page's first paint, in the theme's colors
    // (app-renderer/src/main.tsx), as today's window is.
    show: false,
    // No frame: the page's header is the title bar (system/theme.ts).
    ...windowFrame(process.platform, nativeTheme),
    webPreferences: {
      session: windowSession,
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      // A view's embedded pages run in <webview> guests, each vetted
      // before it attaches (embeds.ts).
      webviewTag: true,
    },
  })
  appWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    if (!vetAttach(webPreferences, params, EMBED_PRELOAD)) event.preventDefault()
  })
  appWindow.webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url)
    return { action: "deny" }
  })
  appWindow.webContents.on("will-navigate", (event, url) => {
    if (isPageUrl(url, page)) return
    event.preventDefault()
    openInBrowser(url)
  })
  appWindow.once("ready-to-show", () => appWindow.show())
  followWindowColors(appWindow, nativeTheme, process.platform)
  return appWindow
}

/** Answers a request for the page's scheme from the renderer's build, through the path guard. */
function servePage(request: Request): Promise<Response> {
  return Effect.runPromise(
    pageFile(request.url, RENDERER).pipe(
      Effect.flatMap((file) =>
        file === undefined
          ? Effect.succeed(notFound())
          : Effect.tryPromise(() => net.fetch(pathToFileURL(file).href)),
      ),
      Effect.orElseSucceed(notFound),
      Effect.provide(NodeFileSystemLive),
    ),
  )
}

/** How many asset requests main resolves at once; the rest wait their turn. */
const MAX_ASSET_LOOKUPS = 16

/**
 * Serves the assets of the runbooks the engine has open, through the path
 * guard (runbookAssets.ts), as `assetServer`, until the scope closes. It
 * asks the engine in context which runbook a host's session has open.
 */
const serveRunbookAssets: Effect.Effect<void, never, Scope.Scope | FileSystem | EngineServed> =
  Effect.gen(function* () {
    const runbookOf = sessionRunbook(yield* makeInProcessClient("person"))
    const lookups = yield* Semaphore.make(MAX_ASSET_LOOKUPS)
    const run = yield* FiberSet.makeRuntimePromise<FileSystem>()
    assetServer = (request, typeOf) =>
      run(lookups.withPermits(1)(serveRunbookAsset(request, runbookOf, typeOf)))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        assetServer = undefined
      }),
    )
  })

/** The schemes the OS may open for the window: the browser's, and the mail app's. */
const EXTERNAL_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"])

/** Opens an http, https or mailto URL in the app the OS has for it, and does nothing with any other. */
function openInBrowser(url: string): void {
  const parsed = URL.parse(url)
  if (parsed === null || !EXTERNAL_SCHEMES.has(parsed.protocol)) return
  shell
    .openExternal(parsed.href)
    .catch((error: unknown) => console.error("A link could not open outside the app:", error))
}

/**
 * Opens the two embed partitions' sessions, each denying what a guest asks
 * for, and hardens each guest, closing one in any other session: vetAttach
 * puts every guest it lets attach in one of the two. The local partition's
 * session serves runbook assets, as the window's does.
 */
function openEmbedSessions(): void {
  const embeds = new Map<Session, EmbedPartition>()
  for (const partition of [LOCAL_EMBED_PARTITION, WEB_EMBED_PARTITION] as const) {
    const embedSession = session.fromPartition(partition)
    installEmbedSession(embedSession, partition)
    embeds.set(embedSession, partition)
  }
  session
    .fromPartition(LOCAL_EMBED_PARTITION)
    .protocol.handle(ASSET_SCHEME, assetHandler(pageAssetType))
  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() !== "webview") return
    if (embeds.has(contents.session)) hardenEmbedGuest(contents)
    else contents.close()
  })
}
