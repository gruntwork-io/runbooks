import os from "node:os"
import path from "node:path"
import tls from "node:tls"
import { pathToFileURL } from "node:url"
import {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  type MessageBoxOptions,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  type Session,
  session,
  shell,
} from "electron"
import { Cause, Effect, Fiber, FiberSet, Layer, type Scope, Semaphore } from "effect"
// electron-updater's autoUpdater is a getter that makes the updater: only a packaged app reads it.
import electronUpdater from "electron-updater"
import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"
import { coldReadSystemPems } from "@runbooks/core/domain/tls/system-ca"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import { STOP_GRACE_MS } from "@runbooks/core/services/ProcessSpawner"
import {
  ChildProcessSpawnerLive,
  stopsEnded,
} from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { appDataFolder } from "@runbooks/platform-node/layers/appDataFolder"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import {
  ProcessEnvironmentLive,
  scriptEnvironment,
} from "@runbooks/platform-node/layers/ProcessEnvironment"
import { APP_USER_DATA, TEST_PORT_VARIABLE } from "@runbooks/platform-node/mcp/contract"
import { contentSecurityPolicy } from "./contentSecurityPolicy.ts"
import { contextMenuTemplate } from "./contextMenu.ts"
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
  type Launches,
} from "./launch.ts"
import { makeLaunchNotices } from "./launchNotices.ts"
import { allowLogDownloads, pageOrigin } from "./logs/downloads.ts"
import { APP_PAGE, isPageUrl, pageFile } from "./pageScheme.ts"
import { grants } from "./clipboardPermission.ts"
import { notFound } from "./pathGuard.ts"
import { loadedAndShown, loadPage, showWhenReady } from "./pageLoad.ts"
import { clonesFolder, removeClones } from "./remoteRunbook.ts"
import { placeBeforeShow } from "./windowPlace.ts"
import {
  pageAssetType,
  serveRunbookAsset,
  sessionRunbook,
  windowAssetType,
} from "./runbookAssets.ts"
import { PAGE_SCHEME } from "./schemes.ts"
import { INSECURE_SESSION_KEY, insecureSessionKeyOn, safeStorageCipher } from "./sessionCipher.ts"
import { serveAppCommands } from "./system/appCommands.ts"
import { runbookReloader, serveApplicationMenu } from "./system/applicationMenu.ts"
import { cliActions } from "./system/cliInstallDialogs.ts"
import { splitEnvironment } from "./system/electronEnvironment.ts"
import { shellFolderOpener } from "./system/folderOpener.ts"
import { dialogPathPicker } from "./system/pathPicker.ts"
import { type Leaving, makeLeaving } from "./system/leaving.ts"
import { makeStopQuestion, type StopQuestion } from "./system/stopQuestion.ts"
import { chooseCustomCa } from "./system/customCaChoice.ts"
import { askToOpenRunbook, closeRunbook } from "./system/systemMenu.ts"
import { makeLivePath, populateShellEnv } from "./system/shellEnvironment.ts"
import { followWindowColors, serveTheme, windowFrame } from "./system/theme.ts"
import { makeZoom } from "./system/zoom.ts"
import { BUNDLE_FILE, makeMainTrust, serveCustomCa } from "./system/trust.ts"
import { keepEarlierSessions } from "./system/earlierSessions.ts"
import { startUpdater } from "./system/updater.ts"
import { appBoilerplate } from "./vendoredBoilerplate.ts"
import { appTrash, testTrashFolderOn } from "./sessions/trash.ts"
import { desktopFolders } from "./sessions/launchFolder.ts"
import { makeRecentChanges } from "./sessions/recent.ts"
import { appPlugins } from "./vendoredPlugins.ts"

declare const __RUNBOOKS_VERSION__: string

/** A partition without the persist: prefix is kept in memory. */
const PARTITION = "window"

const RENDERER = path.join(import.meta.dirname, "../renderer")

const PRELOAD = path.join(import.meta.dirname, "../preload/index.cjs")
const EMBED_PRELOAD = path.join(import.meta.dirname, "../preload/embed.cjs")

const RESOURCES = app.isPackaged
  ? process.resourcesPath
  : path.join(import.meta.dirname, "../../resources")

const BOILERPLATE = appBoilerplate(
  RESOURCES,
  process.platform,
  app.isPackaged,
  path.join(import.meta.dirname, "wasmWorker.js"),
)

if (!app.commandLine.hasSwitch("user-data-dir")) {
  // Electron gives a relative XDG_CONFIG_HOME back as it is, and setPath throws on a relative path.
  const appData =
    process.platform === "linux"
      ? appDataFolder("linux", process.env, os.homedir())
      : app.getPath("appData")
  app.setPath("userData", path.join(appData, APP_USER_DATA))
}

const clones = clonesFolder(app.getPath("userData"))

const RemoteLive = Layer.mergeAll(
  GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
  ChildProcessSpawnerLive,
  ProcessEnvironmentLive,
)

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

const keepEarlierSessionsAfter = (
  loaded: Effect.Effect<boolean>,
  ask: ReturnType<typeof oneBoxAtATime>["ask"],
  folderOpener: ReturnType<typeof shellFolderOpener>,
) =>
  Effect.forkScoped(
    keepEarlierSessions({
      userData: app.getPath("userData"),
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
      loaded,
      ask,
      folderOpener,
      log: (line) => console.warn(line),
    }),
  )

// Electron takes this once, before the app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: PAGE_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: ASSET_SCHEME, privileges: { standard: true, secure: true, stream: true } },
])

const firstInstance = app.requestSingleInstanceLock()
if (!firstInstance) app.quit()

const launchContext = { defaultApp: process.defaultApp === true, desktop: desktopFolders() }

const watch = watchModeOf(process.argv)

const laterLaunches = Effect.runSync(makeLaterLaunches())

const fileLaunches = makeFileLaunches(
  launchOf(process.argv, startedIn(), launchContext),
  laterLaunches,
  (line) => console.error(line),
)

const recentChanges = makeRecentChanges(
  (runbook) => app.addRecentDocument(runbook),
  (line) => console.error(line),
  clones,
)

app.on("second-instance", (_event, argv, workingDirectory) => {
  focusWindow()
  const later = laterLaunch(argv, workingDirectory, launchContext)
  if (later !== undefined) waitToOpen(laterLaunches, later, (line) => console.error(line))
})

// macOS gives a file opened with the app as open-file, before ready on a cold start: listen first.
app.on("open-file", (event, file) => {
  event.preventDefault()
  focusWindow()
  fileLaunches.openFile(file)
})

const launched = { ...process.env }
// Before anything below reads process.env, which a desktop launch fills from the login shell.
if (firstInstance)
  populateShellEnv({
    platform: process.platform,
    env: process.env,
    log: (line) => console.warn(line),
  })
// Before Electron can start a program: its children get process.env, and Runbooks' own `environment`.
const environment = splitEnvironment(process.platform, process.env)
const livePath = makeLivePath({
  platform: process.platform,
  env: environment,
  launched,
  log: (line) => console.warn(line),
})

const processEnvironment = scriptEnvironment(process.platform, environment)

if (fakeCredentialsOn(app.isPackaged, processEnvironment))
  console.warn(
    `${FAKE_CREDENTIALS}=1: credential blocks sign in against the fake providers, not AWS or any other.`,
  )

if (!app.isPackaged && processEnvironment[TEST_PORT_VARIABLE] !== undefined)
  console.warn(
    `${TEST_PORT_VARIABLE}=${processEnvironment[TEST_PORT_VARIABLE]}: while agent access is on, the app listens for agents on port ${agentPort(false, processEnvironment)}.`,
  )

const insecureKey = insecureSessionKeyOn(app.isPackaged, processEnvironment)
if (insecureKey)
  console.warn(
    `${INSECURE_SESSION_KEY}=1: where Linux has no secret service, sessions are encrypted with the key Chromium hardcodes, which protects nothing.`,
  )

// Electron answers a client-certificate ask with the OS store's first one, identifying the user.
app.on("select-client-certificate", (event, _contents, _url, _certificates, callback) => {
  event.preventDefault()
  callback()
})

app.on("window-all-closed", () => app.quit())

const QUIT_DEADLINE = 2 * STOP_GRACE_MS

let engine: Fiber.Fiber<void> | undefined
let quitting: "no" | "stopping the engine" | "stopped" = "no"

let assetServer:
  | ((request: Request, typeOf: (file: string) => string) => Promise<Response>)
  | undefined

const assetHandler =
  (typeOf: (file: string) => string) =>
  (request: Request): Promise<Response> =>
    assetServer === undefined ? Promise.resolve(notFound()) : assetServer(request, typeOf)

const stopThenQuit = (running: Fiber.Fiber<void>) => {
  if (quitting !== "no") return
  quitting = "stopping the engine"
  Effect.runFork(
    Fiber.interrupt(running).pipe(
      Effect.andThen(stopsEnded),
      // Only once no script runs: one may still read its runbook's folder.
      Effect.andThen(removeClonesFolder),
      Effect.timeoutOption(QUIT_DEADLINE),
      Effect.ensuring(
        Effect.sync(() => {
          quitting = "stopped"
          // On a later turn: Electron drops an app.quit() made while will-quit's handlers run.
          setImmediate(() => app.quit())
        }),
      ),
    ),
  )
}

app.on("will-quit", (event) => {
  if (engine === undefined || quitting === "stopped") return
  event.preventDefault()
  stopThenQuit(engine)
})

const quitOnSignal = () => {
  if (engine !== undefined) stopThenQuit(engine)
  app.quit()
}

if (firstInstance)
  app
    .whenReady()
    .then(() => {
      // Electron's own handlers, there by now, let a second signal kill the app in the middle of its stop.
      for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) process.on(signal, quitOnSignal)
      const devServerUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
      const devServer = devServerUrl === undefined ? undefined : new URL(devServerUrl)
      const page = devServer ?? APP_PAGE
      const trust = makeMainTrust({
        bundle: path.join(app.getPath("userData"), BUNDLE_FILE),
        tls,
        env: environment,
        log: (line) => console.warn(line),
        coldRead: (store) =>
          coldReadSystemPems(process.execPath, os.homedir(), store).pipe(
            Effect.provide(Layer.mergeAll(ChildProcessSpawnerLive, ProcessEnvironmentLive)),
          ),
      })
      openEmbedSessions()
      const appWindow = openWindow(devServer)
      const zoom = makeZoom(appWindow, followWindowColors(appWindow, nativeTheme, process.platform))
      const shown = showWhenReady(appWindow)
      appWindow.on("focus", livePath.refresh)
      followDropped(appWindow.webContents, page, laterLaunches, (line) => console.error(line))
      const showBox = boxesOn(appWindow)
      const stopQuestion = makeStopQuestion({ front: focusWindow, show: showBox })
      const leaving = makeLeaving({
        window: appWindow,
        quit: () => app.quit(),
        stopping: () => quitting !== "no",
        log: (line) => console.error(line),
      })
      powerMonitor.on("shutdown", leaving.shuttingDown)
      autoUpdater.on("before-quit-for-update", leaving.quittingForUpdate)
      startUpdater({
        packaged: app.isPackaged,
        updater: () => electronUpdater.autoUpdater,
        dialog,
        log: (line) => console.warn(line),
        restart: (install) => leaving.leave("restart", install),
        installFailed: leaving.installFailed,
      })
      const cliDialogs = {
        host: {
          platform: process.platform,
          execPath: process.execPath,
          isPackaged: app.isPackaged,
          env: environment,
        },
        dialog,
        window: appWindow,
        log: (line: string) => console.error(line),
      }
      const cli = cliActions(cliDialogs)
      const boxes = oneBoxAtATime(showBox, (error) =>
        console.error("The window could not show why a runbook did not open:", error),
      )
      const notices = makeLaunchNotices({
        later: laterLaunches,
        log: (line) => console.error(line),
        box: boxes.tell,
      })
      const folderOpener = shellFolderOpener(
        (folder) => shell.openPath(folder),
        (file) => shell.showItemInFolder(file),
      )
      const serveTrust = Effect.gen(function* () {
        yield* serveCustomCa(trust, (line) => console.warn(line))
        const run = yield* FiberSet.makeRuntimePromise<EngineServed | FileSystem>()
        const person = yield* makeInProcessClient("person")
        const reloadRunbook = yield* runbookReloader(appWindow, (line) => console.error(line))
        yield* serveAppCommands(
          {
            reloadRunbook: () => reloadRunbook("cached"),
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
            closeRunbook: () =>
              void run(
                closeRunbook(person, {
                  stopQuestion,
                  reload: () => {
                    if (!appWindow.isDestroyed()) appWindow.webContents.reload()
                  },
                  log: (line) => console.error(line),
                }),
              ),
            closeLaunchNotice: notices.close,
            retryLaunch: notices.retry,
            ...cli.actions,
            ...zoom.actions,
          },
          (line) => console.error(line),
        )
      })
      engine = Effect.runFork(
        Effect.gen(function* () {
          const ipcProtocol = yield* makeIpcServerProtocol({
            contents: appWindow.webContents,
            page,
            log: (line) => console.warn(line),
          })
          const firstLoad = loadPage(appWindow.webContents, page.href, console.error)
          void firstLoad.then((loaded) => {
            if (!loaded) notices.noPage()
          })
          yield* removeClonesFolder
          return yield* Effect.andThen(
            Effect.andThen(
              Effect.andThen(
                Effect.andThen(
                  Effect.andThen(
                    Effect.andThen(
                      keepEarlierSessionsAfter(
                        Effect.promise(() => loadedAndShown(firstLoad, shown)),
                        boxes.ask,
                        folderOpener,
                      ),
                      Effect.andThen(serveRunbookAssets, askOnLeaving(leaving, stopQuestion)),
                    ),
                    Effect.andThen(serveTheme(nativeTheme), zoom.serve),
                  ),
                  serveTrust,
                ),
                serveApplicationMenu({
                  window: appWindow,
                  shown,
                  later: laterLaunches,
                  stopQuestion,
                  openInBrowser,
                  log: (line) => console.error(line),
                  cli: cli.actions,
                  recents: recentChanges,
                  zoom: zoom.actions,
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
              watch,
              clones,
              log: (line) => console.error(line),
              show: () => {
                if (!appWindow.isDestroyed()) appWindow.webContents.reload()
              },
              notices,
              mayReplace: mayOpenInPlace(stopQuestion),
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
                  watch,
                  liveEnvironment: {
                    now: Effect.map(
                      Effect.all([trust.runEnvironment, livePath.runEnvironment]),
                      ([caBundle, loginPath]) => ({ ...caBundle, ...loginPath }),
                    ),
                    freshPath: livePath.freshPath,
                    reads: livePath.reads,
                  },
                  customCa: trust.changes,
                  systemTrust: trust,
                  packaged: app.isPackaged,
                  plugins: appPlugins(RESOURCES, app.isPackaged),
                  boilerplate: BOILERPLATE.cli,
                  boilerplateWasm: BOILERPLATE.wasm,
                  previewParserWorker: path.join(import.meta.dirname, "previewParserWorker.js"),
                  sessionCipher: safeStorageCipher(safeStorage, {
                    platform: process.platform,
                    insecureKey,
                  }),
                  trash: appTrash(
                    (item) => shell.trashItem(item),
                    testTrashFolderOn(app.isPackaged, processEnvironment),
                  ),
                  cliInstaller: cli.installer,
                  pathPicker: dialogPathPicker({ window: appWindow, dialog }),
                  folderOpener,
                  recentSessions: recentChanges.service,
                  firstLaunch: notices.service,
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

const boxesOn =
  (appWindow: BrowserWindow) =>
  (box: MessageBoxOptions): Promise<number | undefined> =>
    appWindow.isDestroyed()
      ? Promise.resolve(undefined)
      : dialog.showMessageBox(appWindow, box).then(({ response }) => response)

const askOnLeaving = (leaving: Leaving, stopQuestion: StopQuestion) =>
  Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
    yield* leaving.asks((why) => stopQuestion.mayStop(person, why))
  })

const mayOpenInPlace =
  (stopQuestion: StopQuestion): Launches["mayReplace"] =>
  (client, replaced) =>
    stopQuestion.mayStop(client, "open", replaced).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          console.error(`Runbooks could not ask before opening: ${error.message}`)
          return false
        }),
      ),
    )

function focusWindow(): void {
  const [appWindow] = BrowserWindow.getAllWindows()
  if (appWindow === undefined) return
  if (appWindow.isMinimized()) appWindow.restore()
  appWindow.focus()
}

function startedIn(): string | undefined {
  try {
    return process.cwd()
  } catch {
    return undefined
  }
}

function openWindow(devServer: URL | undefined): BrowserWindow {
  const windowSession = session.fromPartition(PARTITION)
  const page = devServer ?? APP_PAGE
  windowSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(grants(permission, details.requestingUrl, page)),
  )
  windowSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    grants(permission, requestingOrigin, page),
  )
  allowLogDownloads(windowSession, pageOrigin(page))
  const policy = contentSecurityPolicy(devServer)
  windowSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [policy] },
    })
  })
  windowSession.protocol.handle(PAGE_SCHEME, servePage)
  // Before the page loads: Electron gives a frame loaders only for schemes handled as it commits.
  windowSession.protocol.handle(ASSET_SCHEME, assetHandler(windowAssetType))

  const appWindow = new BrowserWindow({
    name: "main",
    windowStatePersistence: true,
    width: 1280,
    height: 900,
    minWidth: 1024,
    minHeight: 600,
    show: false,
    ...windowFrame(process.platform, nativeTheme),
    webPreferences: {
      session: windowSession,
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: true,
    },
  })
  placeBeforeShow(appWindow, process.platform, screen)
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
  appWindow.webContents.on("context-menu", (_event, params) => {
    const template = contextMenuTemplate(params, {
      opensOutside: (url) => externalUrl(url) !== undefined,
      openLink: openInBrowser,
      copyLink: (url) => {
        clipboard
          .writeText(url)
          .catch((error: unknown) => console.error("A link could not be copied:", error))
      },
    })
    if (template.length > 0) Menu.buildFromTemplate(template).popup({ window: appWindow })
  })
  return appWindow
}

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

const MAX_ASSET_LOOKUPS = 16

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

const EXTERNAL_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"])

function externalUrl(url: string): URL | undefined {
  const parsed = URL.parse(url)
  return parsed !== null && EXTERNAL_SCHEMES.has(parsed.protocol) ? parsed : undefined
}

function openInBrowser(url: string): void {
  const parsed = externalUrl(url)
  if (parsed === undefined) return
  shell
    .openExternal(parsed.href)
    .catch((error: unknown) => console.error("A link could not open outside the app:", error))
}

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
