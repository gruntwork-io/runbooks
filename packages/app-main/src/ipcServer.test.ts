import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Queue, type Scope, Stream } from "effect"
import { type Rpc, RpcClient, type RpcMessage, RpcSerialization, type RpcServer } from "effect/rpc"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineClient,
  EngineProtocol,
  type LaunchNotice,
  RunbookUnreadable,
  type WatchMode,
} from "@runbooks/core/protocol"
import type { GitClient } from "@runbooks/core/services/GitClient"
import { VcsCredentials } from "@runbooks/core/services/VcsCredentials"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { ProcessEnvironmentLive } from "@runbooks/platform-node/layers/ProcessEnvironment"
import { FROM_PAGE, MAX_PAGE_MESSAGE, TO_PAGE } from "./bridge.ts"
import { DROPPED as DROP } from "./dropped.ts"
import { appEngine } from "./engine.ts"
import {
  DROPPED,
  isAppPage,
  makeIpcServerProtocol,
  MAX_QUEUED,
  serveEngineToPage,
} from "./ipcServer.ts"
import {
  firstLaunchNotice,
  followDropped,
  type Launch,
  type Launches,
  makeFileLaunches,
  makeLaterLaunches,
  MAX_NOTICE_LINE,
  MAX_WAITING_LAUNCHES,
  openFromUrl,
  serveLaunch,
  waitToOpen,
} from "./launch.ts"

// The server end over stand-ins for the window's web contents and its
// frames, serving the app's real engine over a temporary user data folder.
// A page is a listener on what main sends, and an emitter of what it sends.

/** The page main loads in a build (pageScheme.ts). */
const PAGE = new URL("runbooks-app://window/index.html")

/** A frame, as `WebFrameMain` describes one. */
interface FakeFrame {
  url: string
  parent: FakeFrame | null
  detached: boolean
  processId: number
  routingId: number
}

const mainFrame = (routingId = 1, url = PAGE.href): FakeFrame => ({
  url,
  parent: null,
  detached: false,
  processId: 7,
  routingId,
})

/** The window's web contents: what the server reads and calls of `WebContents`. */
class FakeContents extends EventEmitter {
  readonly ipc = new EventEmitter()
  mainFrame = mainFrame()
  destroyed = false
  type = "window"
  /** What the page now shown hears from main. */
  page: ((text: string) => void) | undefined
  isDestroyed() {
    return this.destroyed
  }
  getType() {
    return this.type
  }
  send(channel: string, text: string) {
    if (channel === TO_PAGE) this.page?.(text)
  }
  /** Shows a new document in the main frame, as a load or a reload commits one. */
  navigate(frame: FakeFrame = mainFrame(this.mainFrame.routingId)) {
    this.mainFrame = frame
    this.page = undefined
    this.emit("did-navigate")
  }
  /** Sends `message` to main as `frame` would, from `sender`. */
  fromFrame(frame: FakeFrame | null, message: unknown, sender: unknown = this) {
    this.ipc.emit(FROM_PAGE, { sender, senderFrame: frame }, message)
  }
}

let folder: string
let contents: FakeContents
let logged: string[]
/** What main told the window of the launches it served (`Launches.tell`). */
let told: LaunchNotice[]
/** What main kept for the window of the app's own launch (`Launches.keepFirst`). */
let kept: LaunchNotice[]
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-ipc-server-")))
  contents = new FakeContents()
  logged = []
  told = []
  kept = []
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

/** What the server took from the page and tried to send it, by client id. */
interface Seen {
  readonly taken: Array<[number, RpcMessage.FromClientEncoded]>
  readonly sent: Array<[number, RpcMessage.FromServerEncoded]>
}

/**
 * Runs `use` with the server serving the engine over the stand-in contents,
 * which have not loaded a page yet. The protocol is wrapped to see what the
 * server takes and sends.
 */
const withServer = <A>(use: (seen: Seen) => Effect.Effect<A, unknown, Scope.Scope>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const protocol = yield* makeIpcServerProtocol({
          contents,
          page: PAGE,
          log: (line) => logged.push(line),
        })
        const seen: Seen = { taken: [], sent: [] }
        const watched: RpcServer.Protocol["Service"] = {
          ...protocol,
          run: (receive) =>
            protocol.run((client, message) => {
              seen.taken.push([client, message])
              return receive(client, message)
            }),
          send: (client, response, transferables) => {
            seen.sent.push([client, response])
            return protocol.send(client, response, transferables)
          },
        }
        yield* serveEngineToPage(watched).pipe(
          Effect.provide(
            appEngine({
              systemTrust: unchangedSystemTrust,
              boilerplate: {
                path: "/app/resources/bin/boilerplate",
                whenMissing: "Reinstall the test app.",
              },
              previewParserWorker: "/app/main/previewParserWorker.js",
              boilerplateWasm: {
                folder: "/app/resources/wasm",
                whenMissing: "Reinstall the test app.",
                worker: "/app/main/wasmWorker.js",
              },
              userData: path.join(folder, "user data"),
              legacySettings: path.join(folder, "user data"),
              appVersion: "0.31.0",
              packaged: true,
              plugins: {
                binDir: "/app/resources/bin",
                lockFile: "/app/resources/plugins.lock",
                whenMissing: "Reinstall.",
              },
              sessionCipher: testSessionCipher(),
              processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
            }),
          ),
          Effect.forkScoped,
        )
        return yield* use(seen)
      }),
    ),
  )

/** Runs `use` with the server end alone, which no server reads from. */
const withProtocol = <A>(
  use: (protocol: RpcServer.Protocol["Service"]) => Effect.Effect<A, unknown, Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        makeIpcServerProtocol({ contents, page: PAGE, log: (line) => logged.push(line) }),
        use,
      ),
    ),
  )

/** The server's answer to `requestId`, as it sends one. */
const exitOf = (requestId: string, value: string): RpcMessage.FromServerEncoded => ({
  _tag: "Exit",
  requestId,
  exit: { _tag: "Success", value },
})

const { codecFor } = RpcSerialization.json

/** A client on the page the contents show now, as the renderer makes one. */
const pageClient = Effect.fnUntraced(function* () {
  const page = contents
  const frame = page.mainFrame
  const receiver =
    yield* Deferred.make<(message: RpcMessage.FromServerEncoded) => Effect.Effect<void>>()
  page.page = (text) => {
    Effect.runFork(Effect.flatMap(Deferred.await(receiver), (deliver) => deliver(JSON.parse(text))))
  }
  const protocol = RpcClient.Protocol.of({
    run: (_client, receive) => Effect.andThen(Deferred.succeed(receiver, receive), Effect.never),
    send: (_client, request) => Effect.sync(() => page.fromFrame(frame, JSON.stringify(request))),
    supportsAck: true,
    supportsTransferables: false,
    codecFor,
  })
  const client: EngineClient = yield* RpcClient.make(EngineProtocol).pipe(
    Effect.provideService(RpcClient.Protocol, protocol),
  )
  return client
})

/** A page that sends raw messages, and keeps what main sends it. */
const rawPage = () => {
  const frame = contents.mainFrame
  const heard: RpcMessage.FromServerEncoded[] = []
  contents.page = (text) => heard.push(JSON.parse(text))
  return {
    heard,
    send: (message: object) => contents.fromFrame(frame, JSON.stringify(message)),
    frame,
  }
}

const request = (id: string, tag: string, payload: unknown = null) => ({
  _tag: "Request",
  id,
  tag,
  payload,
  headers: [],
})

/** Waits until `ready` holds, for at most two seconds. */
const until = (ready: () => boolean) =>
  Effect.promise(async () => {
    for (let waited = 0; !ready(); waited += 5) {
      if (waited > 2000) throw new Error("It did not happen within two seconds.")
      await Bun.sleep(5)
    }
  })

/** Lets every fiber that can run, run. */
const settle = Effect.promise(() => Bun.sleep(50))

/** Whether the server answered `id`, and not with a failure. */
const answered = (heard: RpcMessage.FromServerEncoded[], id: string) =>
  heard.some(
    (message) =>
      message._tag === "Exit" && message.requestId === id && message.exit._tag === "Success",
  )

const chunks = (heard: RpcMessage.FromServerEncoded[], id: string) =>
  heard.filter((message) => message._tag === "Chunk" && message.requestId === id)

const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/end-to-end")

describe("the engine over IPC", () => {
  it("answers the app's page, whose commands are a person's", async () => {
    const result = await withServer(() =>
      Effect.gen(function* () {
        contents.navigate()
        const client = yield* pageClient()
        const settings = yield* client.GetSettings()
        // Only a person may change settings or trust a runbook.
        const changed = yield* client.ChangeSettings({ changes: { theme: "dark" } })
        const opened = yield* client.OpenSession({ path: path.join(FIXTURE, "runbook.mdx") })
        if (opened._tag !== "Opened") throw new Error("The fixture did not open.")
        const trusted = yield* client.TrustSession({
          session: opened.session.session,
          hash: opened.session.trust.hash,
        })
        return { file: settings.file, changed: changed._tag, trusted: trusted._tag }
      }),
    )
    expect(result).toEqual({
      file: path.join(folder, "user data", "settings.json"),
      changed: "Changed",
      trusted: "Trusted",
    })
  })

  const refused: Array<[string, () => void]> = [
    [
      "a subframe of the app's page",
      () =>
        contents.fromFrame(
          { ...mainFrame(2), parent: contents.mainFrame },
          JSON.stringify(request("r", "GetSettings")),
        ),
    ],
    [
      "a frame that has gone",
      () => contents.fromFrame(null, JSON.stringify(request("r", "GetSettings"))),
    ],
    [
      "the main frame being replaced",
      () =>
        contents.fromFrame(
          { ...contents.mainFrame, detached: true },
          JSON.stringify(request("r", "GetSettings")),
        ),
    ],
    [
      "a main frame the window no longer shows",
      () => contents.fromFrame(mainFrame(9), JSON.stringify(request("r", "GetSettings"))),
    ],
    [
      "another page in the app's window",
      () => {
        contents.mainFrame = mainFrame(1, "https://example.com/")
        contents.fromFrame(contents.mainFrame, JSON.stringify(request("r", "GetSettings")))
      },
    ],
    [
      "the app's page with a query",
      () => {
        contents.mainFrame = mainFrame(1, `${PAGE.href}?from=elsewhere`)
        contents.fromFrame(contents.mainFrame, JSON.stringify(request("r", "GetSettings")))
      },
    ],
    [
      "another file in the app's folder",
      () => {
        contents.mainFrame = mainFrame(1, new URL("other.html", PAGE).href)
        contents.fromFrame(contents.mainFrame, JSON.stringify(request("r", "GetSettings")))
      },
    ],
    [
      "other web contents",
      () => contents.fromFrame(contents.mainFrame, JSON.stringify(request("r", "GetSettings")), {}),
    ],
    [
      "web contents that are not a window",
      () => {
        contents.type = "webview"
        contents.fromFrame(contents.mainFrame, JSON.stringify(request("r", "GetSettings")))
      },
    ],
  ]

  it.each(refused)("hears nothing from %s, and the server sees nothing", async (_name, send) => {
    const { heard, taken } = await withServer((seen) =>
      Effect.gen(function* () {
        contents.navigate()
        const page = rawPage()
        send()
        yield* settle
        return { heard: [...page.heard], taken: [...seen.taken] }
      }),
    )
    expect(taken).toEqual([])
    expect(heard).toEqual([])
    expect(logged).toEqual([DROPPED.refused])
  })

  it("hears the app's page at any fragment", async () => {
    const heard = await withServer(() =>
      Effect.gen(function* () {
        contents.navigate(mainFrame(1, `${PAGE.href}#/settings`))
        const page = rawPage()
        page.send(request("r", "GetSettings"))
        yield* until(() => answered(page.heard, "r"))
        return page.heard
      }),
    )
    expect(answered(heard, "r")).toBe(true)
  })

  it("drops what is not a request, an ack or an interrupt, or is too long, unread", async () => {
    const taken = await withServer((seen) =>
      Effect.gen(function* () {
        contents.navigate()
        const page = rawPage()
        const garbage: unknown[] = [
          42,
          { _tag: "Request" },
          "not JSON",
          JSON.stringify([request("a", "GetSettings")]),
          JSON.stringify({ _tag: "Eof" }),
          JSON.stringify({ _tag: "Ping" }),
          JSON.stringify({ ...request("b", "GetSettings"), tag: 3 }),
          JSON.stringify({ ...request("c", "GetSettings"), headers: [["only one"]] }),
          // Whitespace JSON.parse would skip, past the length main reads.
          JSON.stringify(request("d", "GetSettings")) + " ".repeat(MAX_PAGE_MESSAGE),
        ]
        for (const message of garbage) contents.fromFrame(page.frame, message)
        yield* settle
        expect(page.heard).toEqual([])
        page.send(request("e", "GetSettings"))
        yield* until(() => answered(page.heard, "e"))
        return seen.taken.map(([, message]) =>
          message._tag === "Request" ? message.id : message._tag,
        )
      }),
    )
    expect(taken).toEqual(["e"])
    expect(logged).toEqual([DROPPED.malformed])
  })

  it("gives each page load a client of its own, which nothing the page sends names", async () => {
    const clients = await withServer((seen) =>
      Effect.gen(function* () {
        contents.navigate()
        const first = rawPage()
        first.send({ ...request("r", "GetSettings"), clientId: 41, client: 41 })
        yield* until(() => answered(first.heard, "r"))
        contents.navigate()
        const second = rawPage()
        second.send({ ...request("r", "GetSettings"), clientId: 0, client: 0 })
        yield* until(() => answered(second.heard, "r"))
        return seen.taken.map(([client]) => client)
      }),
    )
    expect(clients).toEqual([0, 1])
  })

  it("ends the old page's streams when the page reloads, and serves the new page", async () => {
    const result = await withServer((seen) =>
      Effect.gen(function* () {
        contents.navigate()
        const old = rawPage()
        old.send(request("w", "WatchSettings"))
        yield* until(() => chunks(old.heard, "w").length === 1)
        old.send({ _tag: "Ack", requestId: "w" })
        yield* settle

        contents.navigate()
        const sentBefore = seen.sent.length
        const client = yield* pageClient()
        yield* client.ChangeSettings({ changes: { theme: "dark" } })
        const watched = yield* client.WatchSettings().pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.map((views) => views[0]?.settings.theme),
        )
        yield* settle
        return {
          watched,
          toOld: seen.sent.slice(sentBefore).filter(([id]) => id === 0),
          oldHeard: chunks(old.heard, "w").length,
        }
      }),
    )
    expect(result.watched).toBe("dark")
    expect(result.toOld).toEqual([])
    expect(result.oldHeard).toBe(1)
  })

  it("sends a reloaded page nothing the server answers for the page before it", async () => {
    // Each page's client numbers its requests from 0, so an answer to the
    // old page that the server sends after the reload has the id of the new
    // page's first request.
    const heard = await withProtocol((protocol) =>
      Effect.gen(function* () {
        contents.navigate()
        contents.navigate()
        const page = rawPage()
        yield* protocol.send(0, exitOf("0", "the old page's settings"))
        yield* protocol.send(1, exitOf("0", "the new page's settings"))
        return page.heard
      }),
    )
    expect(heard).toEqual([exitOf("0", "the new page's settings")])
  })

  for (const [when, gone] of [
    ["its renderer process goes", () => contents.emit("render-process-gone")],
    [
      "the window's contents are destroyed",
      () => {
        contents.destroyed = true
        contents.emit("destroyed")
      },
    ],
  ] as const)
    it(`tells the server the page's client has ended when ${when}`, async () => {
      const result = await withProtocol((protocol) =>
        Effect.gen(function* () {
          contents.navigate()
          gone()
          const ended = yield* Queue.take(protocol.disconnects).pipe(Effect.timeout("1 second"))
          return { ended, clients: [...(yield* protocol.clientIds)] }
        }),
      )
      expect(result).toEqual({ ended: 0, clients: [] })
    })

  it("sends a stream's next chunk only after the page acks the last", async () => {
    const result = await withServer(() =>
      Effect.gen(function* () {
        contents.navigate()
        const page = rawPage()
        page.send(request("w", "WatchSettings"))
        yield* until(() => chunks(page.heard, "w").length === 1)
        page.send(request("c1", "ChangeSettings", { changes: { theme: "dark" } }))
        page.send(request("c2", "ChangeSettings", { changes: { theme: "light" } }))
        yield* until(() => answered(page.heard, "c1") && answered(page.heard, "c2"))
        yield* settle
        const beforeAck = chunks(page.heard, "w").length
        page.send({ _tag: "Ack", requestId: "w" })
        yield* until(() => chunks(page.heard, "w").length === 2)
        return beforeAck
      }),
    )
    expect(result).toBe(1)
  })

  it("ends the connection of a page that floods main, and serves its next load", async () => {
    const result = await withServer((seen) =>
      Effect.gen(function* () {
        contents.navigate()
        const page = rawPage()
        for (let sent = 0; sent <= MAX_QUEUED; sent++)
          page.send({ _tag: "Ack", requestId: `a${sent}` })
        page.send(request("late", "GetSettings"))
        yield* settle
        const takenFromFlood = seen.taken.length
        contents.navigate()
        const next = rawPage()
        next.send(request("r", "GetSettings"))
        yield* until(() => answered(next.heard, "r"))
        return { takenFromFlood, late: answered(page.heard, "late") }
      }),
    )
    expect(result).toEqual({ takenFromFlood: 0, late: false })
    expect(logged).toEqual([DROPPED.flooded])
  })

  it("logs what it drops once per page load and kind, with nothing of the message", async () => {
    await withServer(() =>
      Effect.gen(function* () {
        contents.navigate()
        const page = rawPage()
        for (let sent = 0; sent < 3; sent++) {
          contents.fromFrame(null, JSON.stringify(request("secret-value", "GetSettings")))
          contents.fromFrame(page.frame, "secret-value")
        }
        contents.navigate()
        contents.fromFrame(null, "secret-value")
        yield* settle
      }),
    )
    expect(logged).toEqual([DROPPED.refused, DROPPED.malformed, DROPPED.refused])
    expect(logged.join("\n")).not.toContain("secret")
    expect(logged.join("\n")).not.toContain("file:")
  })

  it("sends nothing once the window's contents have gone", async () => {
    const heard = await withServer(() =>
      Effect.gen(function* () {
        contents.navigate()
        const page = rawPage()
        page.send(request("w", "WatchSettings"))
        yield* until(() => chunks(page.heard, "w").length === 1)
        contents.destroyed = true
        contents.emit("destroyed")
        page.send({ _tag: "Ack", requestId: "w" })
        page.send(request("r", "GetSettings"))
        yield* settle
        return page.heard.length
      }),
    )
    expect(heard).toBe(1)
  })

  it("stops listening when its scope closes", async () => {
    await withServer(() => Effect.sync(() => contents.navigate()))
    expect(contents.ipc.listenerCount(FROM_PAGE)).toBe(0)
    expect(contents.listenerCount("did-navigate")).toBe(0)
  })
})

/** Credentials for no host. A source the parser refuses gets no further than the hosts. */
const unused = (name: string) => () => Effect.die(`${name} is not used by a refused source`)
const NO_CREDENTIALS = {
  enumerateGitHubHosts: () => Effect.succeed({ configHosts: [], defaultHost: "github.com" }),
  detectProvider: unused("detectProvider"),
  tokenForHost: unused("tokenForHost"),
  detectGitHubEnv: unused("detectGitHubEnv"),
  detectGitHubCli: unused("detectGitHubCli"),
  detectGitLabEnv: unused("detectGitLabEnv"),
  detectGitLabCli: unused("detectGitLabCli"),
  validateDirect: unused("validateDirect"),
  enumerateGitLabHosts: unused("enumerateGitLabHosts"),
  cliStatus: unused("cliStatus"),
  invalidateCache: unused("invalidateCache"),
}
const noCredentials = Layer.succeed(VcsCredentials, NO_CREDENTIALS)

/**
 * The engine a launch's runbook opens on, over the test's user data folder,
 * with what cloning takes. `launchRunbook`, given last, takes the place of
 * the engine's own handler.
 */
const launchEngine = (
  launchRunbook?: Layer.Layer<Rpc.Handler<"LaunchRunbook">>,
  {
    firstLaunch,
    cloning = Layer.merge(
      GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
      noCredentials,
    ),
  }: {
    readonly firstLaunch?: ReturnType<typeof firstLaunchNotice>["service"]
    /** What a remote source is cloned with: git itself, and no credentials, unless a test fakes them. */
    readonly cloning?: Layer.Layer<GitClient | VcsCredentials>
  } = {},
) => {
  const engine = Layer.mergeAll(
    appEngine({
      ...(firstLaunch === undefined ? {} : { firstLaunch }),
      systemTrust: unchangedSystemTrust,
      boilerplate: {
        path: "/app/resources/bin/boilerplate",
        whenMissing: "Reinstall the test app.",
      },
      previewParserWorker: "/app/main/previewParserWorker.js",
      boilerplateWasm: {
        folder: "/app/resources/wasm",
        whenMissing: "Reinstall the test app.",
        worker: "/app/main/wasmWorker.js",
      },
      userData: path.join(folder, "user data"),
      legacySettings: path.join(folder, "user data"),
      appVersion: "0.31.0",
      packaged: true,
      plugins: {
        binDir: "/app/resources/bin",
        lockFile: "/app/resources/plugins.lock",
        whenMissing: "Reinstall.",
      },
      sessionCipher: testSessionCipher(),
      processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    }),
    NodeFileSystemLive,
    cloning,
    ChildProcessSpawnerLive,
    ProcessEnvironmentLive,
  )
  return launchRunbook === undefined ? engine : Layer.merge(engine, launchRunbook)
}

/** A `LaunchRunbook` that keeps each payload main sends in `asked`, and opens nothing. */
const recordingLaunches = (asked: unknown[]) =>
  EngineProtocol.toLayerHandler("LaunchRunbook", (payload) => {
    asked.push(payload)
    return Effect.fail(new RunbookUnreadable({ path: payload.path ?? "", message: "recorded" }))
  })

/**
 * The launches main serves: `first`, those put in `later`, and each time it
 * shows one, in the watch mode the app's command line asked for.
 */
const launchesOf = (
  first: Launch | undefined,
  later: Queue.Dequeue<Launch>,
  shown: string[] = [],
  watch: WatchMode = "notice",
): Launches => ({
  takeFirst: () => first,
  later,
  watch,
  clones: path.join(folder, "user data", "v1", "clones"),
  log: (line) => logged.push(line),
  show: () => shown.push("shown"),
  tell: (notice) => told.push(notice),
  keepFirst: (notice) => kept.push(notice),
})

describe("a runbook the launch names", () => {
  /**
   * Has the page send `ListSessions` before main serves anything, then serves
   * the launch of `argument` and returns what the page heard.
   */
  const listFirst = (
    argument: string,
    launchRunbook?: Layer.Layer<Rpc.Handler<"LaunchRunbook">>,
    watch?: WatchMode,
    launchedFrom?: string,
    remote?: string,
    cloning?: Layer.Layer<GitClient | VcsCredentials>,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* makeIpcServerProtocol({
            contents,
            page: PAGE,
            log: (line) => logged.push(line),
          })
          contents.navigate()
          const client = yield* pageClient()
          const listed = yield* Effect.forkScoped(client.ListSessions())
          yield* settle
          const later = yield* makeLaterLaunches()
          yield* serveLaunch(
            protocol,
            launchesOf(
              {
                argument,
                startedIn: folder,
                ...(launchedFrom === undefined ? {} : { launchedFrom }),
                ...(remote === undefined ? {} : { remote }),
              },
              later,
              [],
              watch,
            ),
          ).pipe(
            Effect.provide(launchEngine(launchRunbook, cloning === undefined ? {} : { cloning })),
            Effect.forkScoped,
          )
          return yield* Fiber.join(listed)
        }),
      ),
    )

  it("is open when a page that asked before the open was done hears back", async () => {
    const sessions = await listFirst(FIXTURE)
    expect(sessions.map(({ path: file }) => file)).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(logged).toEqual([])
    expect(kept).toEqual([])
  })

  it.each(["notice", "runbook", "runbookAndFiles"] as const)(
    "opens in the watch mode the app's command line asks for: %s",
    async (watch) => {
      const asked: unknown[] = []
      await listFirst(FIXTURE, recordingLaunches(asked), watch)
      expect(asked).toEqual([{ path: path.join(FIXTURE, "runbook.mdx"), watch }])
    },
  )

  it("asks the engine to record the folder it was launched from, for a launch there with no runbook to resume", async () => {
    const asked: unknown[] = []
    await listFirst(FIXTURE, recordingLaunches(asked), "notice", "/work/infra")
    expect(asked).toEqual([
      { path: path.join(FIXTURE, "runbook.mdx"), launchedFrom: "/work/infra", watch: "notice" },
    ])
  })

  it("asks the engine to open a remote source's clone as remote, and a runbook on the disk as no such thing", async () => {
    const asked: unknown[] = []
    await listFirst(
      FIXTURE,
      recordingLaunches(asked),
      "notice",
      undefined,
      "https://example.com/rb",
    )
    await listFirst(FIXTURE, recordingLaunches(asked), "notice")
    expect(asked).toEqual([
      {
        path: path.join(FIXTURE, "runbook.mdx"),
        remote: "https://example.com/rb",
        watch: "notice",
      },
      { path: path.join(FIXTURE, "runbook.mdx"), watch: "notice" },
    ])
  })

  it("asks the engine to open the clone a launch that names a remote source makes as remote, with the source and not its credentials", async () => {
    const asked: unknown[] = []
    // A clone that writes `rb/runbook.mdx` in its folder, over ssh, which takes no token.
    const cloning = Layer.merge(
      makeTestGitClient({
        cloneSimple: (_url, dest) =>
          Effect.sync(() => {
            mkdirSync(path.join(dest, "rb"), { recursive: true })
            writeFileSync(path.join(dest, "rb", "runbook.mdx"), "# Remote\n")
          }),
      }),
      Layer.succeed(VcsCredentials, {
        ...NO_CREDENTIALS,
        detectProvider: () => Effect.succeed(undefined),
      }),
    )
    await listFirst(
      "git::ssh://git:not-a-password@git.example.com/org/repo.git//rb",
      recordingLaunches(asked),
      "notice",
      undefined,
      undefined,
      cloning,
    )
    const clones = path.join(folder, "user data", "v1", "clones")
    expect(asked).toEqual([
      {
        path: expect.stringMatching(/\/repo\/rb\/runbook\.mdx$/),
        remote: "git::ssh://git@git.example.com/org/repo.git//rb",
        watch: "notice",
      },
    ])
    expect((asked[0] as { readonly path: string }).path.startsWith(clones)).toBe(true)
  })

  it("is not open when the engine refuses it, and main logs each error with its line", async () => {
    const runbook = path.join(folder, "refused.mdx")
    writeFileSync(runbook, "# Refused\n\n[click](javascript:alert(1))\n")
    const sessions = await listFirst(runbook)
    expect(sessions).toEqual([])
    expect(logged[0]).toBe(`Runbooks could not open ${runbook}:`)
    expect(logged[1]).toStartWith(`  ${runbook}:3:1: `)
    expect(logged[1]).toContain("`javascript:` URLs")
  })

  it("is not open when the engine fails opening it, and main says so and serves the page", async () => {
    // As a runbook nested deep enough to overflow the engine's stack does.
    const dies = EngineProtocol.toLayerHandler("LaunchRunbook", () =>
      Effect.die(new RangeError("Maximum call stack size exceeded")),
    )
    const sessions = await listFirst(FIXTURE, dies)
    expect(sessions).toEqual([])
    expect(logged).toEqual([
      `Runbooks could not open ${FIXTURE}: the engine failed: RangeError: Maximum call stack size exceeded`,
    ])
  })

  it("is not open when its URL can't be read, and main says why in one line, without the URL's credentials", async () => {
    // Built at runtime so secret scanners don't flag the fixture.
    const password = ["hunter", "2"].join("")
    const sessions = await listFirst(`https://someone:${password}@bitbucket.org/o/r/src/main/rb`)
    expect(sessions).toEqual([])
    expect(logged).toEqual([
      "Runbooks could not open https://bitbucket.org/o/r/src/main/rb: unsupported URL format: use a GitHub or GitLab link to a runbook directory or runbook.mdx, or a source like github.com/org/repo//path/to/runbook?ref=main",
    ])
  })

  it("names no token the engine's failure holds", async () => {
    // Assembled at runtime so no credential-shaped literal sits in the source.
    const token = "ghp_" + "a".repeat(36)
    const dies = EngineProtocol.toLayerHandler("LaunchRunbook", () =>
      Effect.die(new Error(`the engine read ${token}`)),
    )
    const sessions = await listFirst(FIXTURE, dies)
    expect(sessions).toEqual([])
    expect(logged).toEqual([
      `Runbooks could not open ${FIXTURE}: the engine failed: Error: the engine read [REDACTED]`,
    ])
  })

  it("is not open when nothing is at its path, and main says so, and keeps it for the window as a later launch's box says it", async () => {
    const sessions = await listFirst("missing")
    expect(sessions).toEqual([])
    expect(logged).toEqual([
      `Runbooks could not open ${path.join(folder, "missing")}: there is no file or folder there.`,
    ])
    expect(kept).toEqual([
      {
        type: "error",
        message: `Runbooks could not open ${path.join(folder, "missing")}`,
        detail: "There is no file or folder there.",
      },
    ])
    expect(told).toEqual([])
  })

  it("gives the page why it did not open once, through the engine main serves it", async () => {
    const first = firstLaunchNotice()
    const taken = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* makeIpcServerProtocol({
            contents,
            page: PAGE,
            log: (line) => logged.push(line),
          })
          contents.navigate()
          const client = yield* pageClient()
          const later = yield* makeLaterLaunches()
          yield* serveLaunch(protocol, {
            ...launchesOf({ argument: "missing", startedIn: folder }, later),
            keepFirst: first.keep,
          }).pipe(
            Effect.provide(launchEngine(undefined, { firstLaunch: first.service })),
            Effect.forkScoped,
          )
          return [yield* client.TakeLaunchNotice(), yield* client.TakeLaunchNotice()]
        }),
      ),
    )
    expect(taken).toEqual([
      {
        type: "error",
        message: `Runbooks could not open ${path.join(folder, "missing")}`,
        detail: "There is no file or folder there.",
      },
      null,
    ])
  })

  it("keeps the engine's errors for the window, as a later launch's box says them", async () => {
    const runbook = path.join(folder, "refused.mdx")
    writeFileSync(runbook, "# Refused\n\n[click](javascript:alert(1))\n")
    await listFirst(runbook)
    expect(kept.map(({ type, message }) => ({ type, message }))).toEqual([
      { type: "error", message: `Runbooks could not open ${runbook}` },
    ])
    expect(kept[0]?.detail).toStartWith(`${runbook}:3:1: `)
  })

  it("is not open when its path can't be read, and main says why", async () => {
    symlinkSync("loop", path.join(folder, "loop"))
    const sessions = await listFirst("loop/runbook.mdx")
    expect(sessions).toEqual([])
    expect(logged).toHaveLength(1)
    expect(logged[0]).toStartWith(
      `Runbooks could not open ${path.join(folder, "loop", "runbook.mdx")}: it can't be read: ELOOP`,
    )
  })
})

describe("a runbook a later launch names", () => {
  /**
   * Serves the launch of `first`, puts each of `later` in line, waits until
   * `done` holds, and returns the runbooks of the sessions the page lists and
   * each time main showed one.
   */
  const serveLater = (
    first: string | undefined,
    later: ReadonlyArray<Launch>,
    done: (shown: ReadonlyArray<string>) => boolean,
    launchRunbook?: Layer.Layer<Rpc.Handler<"LaunchRunbook">>,
    watch?: WatchMode,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* makeIpcServerProtocol({
            contents,
            page: PAGE,
            log: (line) => logged.push(line),
          })
          contents.navigate()
          const client = yield* pageClient()
          const waiting = yield* makeLaterLaunches()
          const shown: string[] = []
          const launches = launchesOf(
            first === undefined ? undefined : { argument: first, startedIn: folder },
            waiting,
            shown,
            watch,
          )
          for (const launch of later) waitToOpen(waiting, launch, launches.log)
          yield* serveLaunch(protocol, launches).pipe(
            Effect.provide(launchEngine(launchRunbook)),
            Effect.forkScoped,
          )
          yield* until(() => done(shown))
          yield* settle
          const sessions = yield* client.ListSessions()
          return { sessions: sessions.map(({ path: file }) => file), shown }
        }),
      ),
    )

  it("opens after the first launch's, from the folder its launch started in, and main shows it", async () => {
    const started = path.join(folder, "elsewhere")
    mkdirSync(path.join(started, "later"), { recursive: true })
    writeFileSync(path.join(started, "later", "runbook.mdx"), "# Later\n")
    const { sessions, shown } = await serveLater(
      FIXTURE,
      [{ argument: "later", startedIn: started }],
      (seen) => seen.length === 1,
    )
    expect(sessions).toEqual([
      path.join(FIXTURE, "runbook.mdx"),
      path.join(started, "later", "runbook.mdx"),
    ])
    expect(shown).toEqual(["shown"])
    expect(logged).toEqual([])
  })

  it("opens in the watch mode the app's own command line asked for", async () => {
    const one = path.join(folder, "one.mdx")
    writeFileSync(one, "# One\n")
    const asked: unknown[] = []
    await serveLater(
      FIXTURE,
      [{ argument: one, startedIn: folder }],
      () => logged.length === 2,
      recordingLaunches(asked),
      "runbook",
    )
    expect(asked).toEqual([
      { path: path.join(FIXTURE, "runbook.mdx"), watch: "runbook" },
      { path: one, watch: "runbook" },
    ])
  })

  it("opens one in place of the runbook shown, which closes once it opens, as File > Open Runbook… asks", async () => {
    const one = path.join(folder, "one.mdx")
    writeFileSync(one, "# One\n")
    const { sessions, shown } = await serveLater(
      FIXTURE,
      [{ argument: one, startedIn: folder, inPlace: true }],
      (seen) => seen.length === 1,
    )
    expect(sessions).toEqual([one])
    expect(shown).toEqual(["shown"])
    expect(logged).toEqual([])
  })

  it("opens one in place of the runbook a person opened, and leaves an agent's opened since open", async () => {
    const agents = path.join(folder, "agents.mdx")
    const one = path.join(folder, "one.mdx")
    writeFileSync(agents, "# The agent's\n")
    writeFileSync(one, "# One\n")
    const sessions = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* makeIpcServerProtocol({
            contents,
            page: PAGE,
            log: (line) => logged.push(line),
          })
          contents.navigate()
          const waiting = yield* makeLaterLaunches()
          const shown: string[] = []
          const launches = launchesOf({ argument: FIXTURE, startedIn: folder }, waiting, shown)
          return yield* Effect.gen(function* () {
            yield* Effect.forkScoped(serveLaunch(protocol, launches))
            const person = yield* makeInProcessClient("person")
            const listed = Effect.map(person.ListSessions(), (all) => all.map((s) => s.path))
            while ((yield* listed).length === 0) yield* Effect.sleep(5)
            yield* person.ChangeSettings({ changes: { agentAccess: true } })
            yield* (yield* makeInProcessClient("agent")).OpenSession({ path: agents })
            waitToOpen(waiting, { argument: one, startedIn: folder, inPlace: true }, launches.log)
            yield* until(() => shown.length === 1)
            yield* settle
            return yield* listed
          }).pipe(Effect.provide(launchEngine()))
        }),
      ).pipe(Effect.timeout("5 seconds")),
    )
    expect(sessions).toEqual([agents, one])
    expect(logged).toEqual([])
  })

  it("keeps the runbook shown when the one to open in its place does not open", async () => {
    const refused = path.join(folder, "refused.mdx")
    writeFileSync(refused, "# Refused\n\n[click](javascript:alert(1))\n")
    const { sessions, shown } = await serveLater(
      FIXTURE,
      [{ argument: refused, startedIn: folder, inPlace: true }],
      () => logged.length === 2,
    )
    expect(sessions).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(shown).toEqual([])
  })

  it("opens one at a time, and main shows each", async () => {
    const one = path.join(folder, "one.mdx")
    const two = path.join(folder, "two.mdx")
    writeFileSync(one, "# One\n")
    writeFileSync(two, "# Two\n")
    const { sessions, shown } = await serveLater(
      undefined,
      [
        { argument: one, startedIn: folder },
        { argument: two, startedIn: folder },
      ],
      (seen) => seen.length === 2,
    )
    expect(sessions).toEqual([one, two])
    expect(shown).toEqual(["shown", "shown"])
  })

  it("is not shown when it does not open, and main says why", async () => {
    const { sessions, shown } = await serveLater(
      FIXTURE,
      [{ argument: "missing", startedIn: folder }],
      () => logged.length === 1,
    )
    expect(sessions).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(shown).toEqual([])
    expect(logged).toEqual([
      `Runbooks could not open ${path.join(folder, "missing")}: there is no file or folder there.`,
    ])
  })

  it("tells the window why one did not open: nothing there, a folder with no runbook, or the runbook's errors", async () => {
    const missing = path.join(folder, "missing")
    const empty = path.join(folder, "empty")
    mkdirSync(empty)
    const refused = path.join(folder, "refused.mdx")
    writeFileSync(refused, "# Refused\n\n[click](javascript:alert(1))\n")
    const large = path.join(folder, "large.mdx")
    writeFileSync(large, `# Large\n\n${"x".repeat(256 * 1024)}\n`)
    const { sessions, shown } = await serveLater(
      FIXTURE,
      [missing, empty, refused, large].map((argument) => ({
        argument,
        startedIn: folder,
        inPlace: true,
      })),
      () => told.length === 4,
    )
    expect(sessions).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(shown).toEqual([])
    expect(told.map(({ type, message }) => [type, message])).toEqual([
      ["error", `Runbooks could not open ${missing}`],
      ["error", `Runbooks could not open ${empty}`],
      ["error", `Runbooks could not open ${refused}`],
      ["error", `Runbooks could not open ${large}`],
    ])
    expect(told[0]?.detail).toBe("There is no file or folder there.")
    expect(told[1]?.detail).toBe("The folder has no runbook.mdx.")
    expect(told[2]?.detail).toStartWith(`${refused}:3:1: \`javascript:\` URLs`)
    expect(told[3]?.detail).toContain("over the 262144 bytes (256 KiB) a runbook file may hold")
  })

  it("tells the window the first 10 of a runbook's errors, and how many more the log has", async () => {
    const refused = path.join(folder, "refused.mdx")
    const links = 12
    writeFileSync(
      refused,
      `# Refused\n\n${Array.from({ length: links }, (_, i) => `[l${i}](javascript:alert(${i}))`).join("\n\n")}\n`,
    )
    await serveLater(
      FIXTURE,
      [{ argument: refused, startedIn: folder, inPlace: true }],
      () => told.length === 1,
    )
    const lines = told[0]?.detail.split("\n") ?? []
    expect(lines).toHaveLength(11)
    expect(lines.slice(0, 10).every((line) => line.startsWith(`${refused}:`))).toBe(true)
    expect(lines.at(-1)).toBe("…and 2 more.")
    // The log has every one.
    expect(logged.filter((line) => line.startsWith(`  ${refused}:`))).toHaveLength(links)
  })

  it("tells the window each line cut to its first 300 characters, and how many it cut, while the log has it whole", async () => {
    // The name of a block is quoted at 60 characters, so what makes the line long is the path, which
    // the line starts with: a file name of the most a folder holds (255 bytes) and the message after it.
    const refused = path.join(folder, `${"r".repeat(200)}.mdx`)
    writeFileSync(refused, "# Refused\n\n<Nope />\n")
    await serveLater(
      FIXTURE,
      [{ argument: refused, startedIn: folder, inPlace: true }],
      () => told.length === 1,
    )
    const [line, ...rest] = told[0]?.detail.split("\n") ?? []
    expect(rest).toEqual([])
    expect(line).toStartWith(`${refused}:3:1: `)
    expect(line).toMatch(/^[^]{300}… \([\d,]+ characters cut\)$/)
    const whole = logged.find((said) => said.startsWith(`  ${refused}:3:1: `)) ?? ""
    expect(whole).toEndWith("Otherwise, check its name.")
    const cut = Number(/\(([\d,]+) characters cut\)$/.exec(line ?? "")?.[1]?.replaceAll(",", ""))
    expect(300 + cut).toBe(whole.length - "  ".length)
  })

  // A line of a notice is its path, where, and the message, and the window cuts it at 300
  // characters: the message says what to do first, and fits below a path of 200.
  it.each([
    ["list items", `# T\n\n${"- a\n".repeat(5_001)}`, "Split the runbook"],
    ["link, emphasis and table characters", `# T\n\n${"*a ".repeat(3_001)}`, "Split the runbook"],
    ["expressions", `<Run id="a" args={[\n${"1,\n".repeat(16_000)}1]} />\n`, "Move the values"],
    ["levels of quotes", `# T\n\n${"> ".repeat(101)}x\n`, "Flatten the runbook"],
    [
      "levels of brackets in an expression",
      `<Run id="a" args={${"[".repeat(101)}${"]".repeat(101)}} />\n`,
      "Flatten the runbook",
    ],
  ])(
    "tells the window, of a runbook of too many %s, what to do, uncut below a path of 200",
    async (_what, source, remedy) => {
      const file = path.join(folder, `${"r".repeat(200 - folder.length - "/.mdx".length)}.mdx`)
      expect(file).toHaveLength(200)
      writeFileSync(file, source)
      await serveLater(
        FIXTURE,
        [{ argument: file, startedIn: folder, inPlace: true }],
        () => told.length === 1,
      )
      const line = told[0]?.detail ?? ""
      expect(line).toStartWith(`${file}:`)
      expect(line).not.toContain("characters cut")
      expect(line.length).toBeLessThanOrEqual(MAX_NOTICE_LINE)
      const said = line.slice(file.length).replace(/^:\d+:\d+: /, "")
      expect(said).toStartWith(remedy)
      // A runbook holds at most 256 KiB, so its place is at most 6 digits and 6 digits.
      expect(said.length).toBeLessThanOrEqual(MAX_NOTICE_LINE - 200 - ":262144:262144: ".length)
    },
  )

  it("tells the window a path and its errors with each invisible character, tab and line break marked", async () => {
    const refused = path.join(folder, "re\u202Efused\tbook.mdx")
    writeFileSync(refused, "# Refused\n\n[click](javascript:alert(1))\n")
    await serveLater(
      FIXTURE,
      [{ argument: refused, startedIn: folder, inPlace: true }],
      () => told.length === 1,
    )
    const marked = path.join(folder, "re[U+202E]fused[U+0009]book.mdx")
    expect(told[0]?.message).toBe(`Runbooks could not open ${marked}`)
    expect(told[0]?.detail).toStartWith(`${marked}:3:1: `)
    expect(`${told[0]?.message}${told[0]?.detail}`).not.toMatch(/[\u202E\t]/u)
  })

  it("tells the window each line redacted before it is marked and cut, and counts exactly what it cut", async () => {
    const token = "ghp_" + "a".repeat(36)
    // Only the Authorization header rule takes this one out.
    const header = "opaque-header-value-0123"
    /** The start of a missing path, `length` characters long: the folder, then x's, a / every 64 so no name is too long. */
    const startOf = (length: number) =>
      `${folder}/${Array.from({ length: length - folder.length - 1 }, (_, at) => (at % 64 === 63 ? "/" : "x")).join("")}`
    const rows: ReadonlyArray<readonly [string, string, string]> = [
      // Why, the path launched, and the line the box says it in.
      ["a token", `${folder}/a-${token}-b`, `${folder}/a-[REDACTED]-b`],
      // Cut first, it would show ghp_a, which no rule knows for a token.
      [
        "a token at 295, redacted before the cut",
        `${startOf(295)}${token}`,
        `${startOf(295)}[REDA\u2026 (5 characters cut)`,
      ],
      // The cut keeps 299, not half the emoji: 351 - 299 is 52, where 351 - 300 would be 51.
      [
        "an emoji the cut would split",
        `${startOf(299)}\uD83D\uDE00${"b".repeat(50)}`,
        `${startOf(299)}\u2026 (52 characters cut)`,
      ],
      // Marked first, the tab is [U+0009], which the rule takes for the credentials, and the header's value is left.
      [
        "a header's value after a tab, redacted before it is marked",
        `${folder}/Authorization:\tBearer ${header}`,
        `${folder}/Authorization:[U+0009]Bearer [REDACTED]`,
      ],
    ]
    await serveLater(
      FIXTURE,
      rows.map(([, argument]) => ({ argument, startedIn: folder, inPlace: true })),
      () => told.length === rows.length,
    )
    expect(rows.map(([why], index) => [why, told[index]?.message])).toEqual(
      rows.map(([why, , line]) => [why, `Runbooks could not open ${line}`]),
    )
    expect(JSON.stringify([told, logged])).not.toMatch(new RegExp(`${token}|${header}`))
  })

  it("refuses a dropped file that isn't a runbook by its name, and tells the window", async () => {
    const notes = path.join(folder, "notes.txt")
    writeFileSync(notes, "# Notes\n")
    const { sessions, shown } = await serveLater(
      FIXTURE,
      [{ argument: notes, startedIn: undefined, inPlace: true, dropped: { files: 1 } }],
      () => told.length === 1,
    )
    expect(sessions).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(shown).toEqual([])
    expect(told).toEqual([
      {
        type: "error",
        message: `Runbooks could not open ${notes}`,
        detail: "It isn't a runbook. Drop a .mdx or .md file, or a folder that holds runbook.mdx.",
      },
    ])
    expect(logged).toEqual([
      `Runbooks could not open ${notes}: it isn't a runbook. Drop a .mdx or .md file, or a folder that holds runbook.mdx.`,
    ])
  })

  it("opens a dropped .md file, a .MDX one, and a folder's runbook.mdx, and tells the window nothing", async () => {
    const md = path.join(folder, "notes.md")
    const upper = path.join(folder, "UPPER.MDX")
    writeFileSync(md, "# Notes\n")
    writeFileSync(upper, "# Upper\n")
    const { sessions } = await serveLater(
      undefined,
      [md, upper, FIXTURE].map((argument) => ({
        argument,
        startedIn: undefined,
        dropped: { files: 1 },
      })),
      (seen) => seen.length === 3,
    )
    expect(sessions).toEqual([md, upper, path.join(FIXTURE, "runbook.mdx")])
    expect(told).toEqual([])
  })

  it("opens the first of several files dropped together and tells the window, or says it tried only the first", async () => {
    const one = path.join(folder, "one.mdx")
    writeFileSync(one, "# One\n")
    const missing = path.join(folder, "missing.mdx")
    const { sessions } = await serveLater(
      FIXTURE,
      [
        { argument: one, startedIn: undefined, inPlace: true, dropped: { files: 3 } },
        { argument: missing, startedIn: undefined, inPlace: true, dropped: { files: 2 } },
      ],
      () => told.length === 2,
    )
    expect(sessions).toEqual([one])
    expect(told).toEqual([
      {
        type: "info",
        message: "3 files dropped; opened the first",
        detail: `Runbooks opens one runbook at a time. It opened ${one}.`,
      },
      {
        type: "error",
        message: `Runbooks could not open ${missing}`,
        detail:
          "There is no file or folder there.\nRunbooks opens one runbook at a time, so it tried only the first of the 2 files dropped.",
      },
    ])
  })

  it("is refused past the launches already waiting, and main says so without its credentials", async () => {
    // Built at runtime so secret scanners don't flag the fixture.
    const password = ["hunter", "2"].join("")
    const waiting = await Effect.runPromise(makeLaterLaunches())
    const launch = {
      argument: `https://someone:${password}@github.com/acme/runbooks/tree/main/walk`,
      startedIn: folder,
    }
    for (let index = 0; index <= MAX_WAITING_LAUNCHES; index += 1)
      waitToOpen(waiting, launch, (line) => logged.push(line))
    expect(logged).toEqual([
      `Runbooks could not open https://github.com/acme/runbooks/tree/main/walk: ${MAX_WAITING_LAUNCHES} launches already wait to open. Launch it again once they have.`,
    ])
    expect(await Effect.runPromise(Queue.size(waiting))).toBe(MAX_WAITING_LAUNCHES)
  })
})

describe("the session a launch shows", () => {
  /**
   * One start of the app over the test's user data folder: serves `first`,
   * puts each of `later` in line, waits until main has shown `shows` of
   * them, and returns the sessions the page lists, each time main showed
   * one, and what it logged.
   */
  const startApp = (
    first: Launch,
    later: ReadonlyArray<Launch> = [],
    shows = 0,
    cloning?: Layer.Layer<GitClient | VcsCredentials>,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* makeIpcServerProtocol({
            contents,
            page: PAGE,
            log: (line) => logged.push(line),
          })
          contents.navigate()
          const client = yield* pageClient()
          const waiting = yield* makeLaterLaunches()
          const shown: string[] = []
          // Each show, as main makes it: the test waits for them, not for a time.
          const eachShow = yield* Queue.unbounded<void>()
          const launches: Launches = {
            ...launchesOf(first, waiting, shown),
            show: () => {
              shown.push("shown")
              Queue.offerUnsafe(eachShow, undefined)
            },
          }
          for (const launch of later) waitToOpen(waiting, launch, launches.log)
          yield* serveLaunch(protocol, launches).pipe(
            Effect.provide(launchEngine(undefined, cloning === undefined ? {} : { cloning })),
            Effect.forkScoped,
          )
          // Main serves the page only once the first launch's open is done,
          // and shows a later launch's runbook once its open is done.
          yield* Queue.takeN(eachShow, shows)
          const sessions = yield* client.ListSessions()
          return { sessions: sessions.map(({ session, path: file }) => ({ session, file })), shown }
        }),
      ),
    )
  const one = () => {
    const file = path.join(folder, "one.mdx")
    writeFileSync(file, "# One\n")
    return file
  }
  const fixture = path.join(FIXTURE, "runbook.mdx")

  it("resumes the session last launched from its folder, in the next start of the app, or the last of all from none", async () => {
    const launched = await startApp({
      argument: FIXTURE,
      startedIn: folder,
      launchedFrom: "/work/infra",
    })
    expect(launched.sessions.map(({ file }) => file)).toEqual([fixture])
    const again = await startApp({ startedIn: folder, launchedFrom: "/work/infra" })
    const fromDock = await startApp({ startedIn: folder })
    expect(again.sessions).toEqual(launched.sessions)
    expect(fromDock.sessions).toEqual(launched.sessions)
    expect(logged).toEqual([])
  })

  it("shows the welcome screen, and says nothing, when no session was launched from its folder", async () => {
    await startApp({ argument: FIXTURE, startedIn: folder, launchedFrom: "/work/infra" })
    const { sessions } = await startApp({ startedIn: folder, launchedFrom: "/work/elsewhere" })
    expect(sessions).toEqual([])
    expect(logged).toEqual([])
  })

  it("resumes, for a later launch, the session launched from its folder and shows it, and leaves one already open as it is", async () => {
    const other = one()
    const before = await startApp(
      { argument: FIXTURE, startedIn: folder, launchedFrom: "/work/infra" },
      [{ argument: other, startedIn: folder, launchedFrom: "/work/app" }],
      1,
    )
    const [infra, app] = before.sessions
    if (infra === undefined || app === undefined)
      throw new Error("The first start opened two runbooks.")
    const { sessions, shown } = await startApp(
      { argument: other, startedIn: folder, launchedFrom: "/work/app" },
      [
        { startedIn: folder, launchedFrom: "/work/app" },
        { startedIn: folder, launchedFrom: "/work/infra" },
      ],
      1,
    )
    expect(sessions).toEqual([app, infra])
    expect(shown).toEqual(["shown"])
    expect(logged).toEqual([])
  })

  it("shows the session of the runbook a later launch names when it is open already but not shown, as it is, and leaves the other open", async () => {
    const other = one()
    const { sessions: opened } = await startApp({ argument: FIXTURE, startedIn: folder })
    const { sessions, shown } = await startApp(
      { argument: FIXTURE, startedIn: folder },
      [
        // The window shows this one, so the first runbook is open and not shown...
        { argument: other, startedIn: folder },
        // ...until a launch names it.
        { argument: FIXTURE, startedIn: folder },
      ],
      2,
    )
    // The first session again, listed last: the window shows what is listed last.
    expect(sessions.map(({ file }) => file)).toEqual([other, fixture])
    expect(sessions[1]?.session).toBe(opened[0]?.session)
    expect(shown).toEqual(["shown", "shown"])
    expect(logged).toEqual([])
  })

  it("shows the session of the runbook a launch that replaces the shown one names when it is open already, and closes only the one replaced", async () => {
    const other = one()
    const { sessions: opened } = await startApp({ argument: FIXTURE, startedIn: folder })
    const { sessions, shown } = await startApp(
      { argument: FIXTURE, startedIn: folder },
      [
        { argument: other, startedIn: folder },
        { argument: FIXTURE, startedIn: folder, inPlace: true },
      ],
      2,
    )
    expect(sessions).toEqual(opened)
    expect(sessions.map(({ file }) => file)).toEqual([fixture])
    expect(shown).toEqual(["shown", "shown"])
    expect(logged).toEqual([])
  })

  it("keeps the session of the runbook shown when a launch names it again, closes nothing and shows nothing, in place of it or beside it", async () => {
    const other = one()
    const { sessions: opened } = await startApp({ argument: FIXTURE, startedIn: folder })
    const { sessions, shown } = await startApp(
      { argument: FIXTURE, startedIn: folder },
      [
        { argument: FIXTURE, startedIn: folder, inPlace: true },
        { argument: FIXTURE, startedIn: folder },
        // Shown once it opens, which is after the two above were answered.
        { argument: other, startedIn: folder },
      ],
      1,
    )
    expect(sessions.map(({ file }) => file)).toEqual([fixture, other])
    expect(sessions[0]?.session).toBe(opened[0]?.session)
    expect(shown).toEqual(["shown"])
    expect(logged).toEqual([])
  })

  describe("of a remote source", () => {
    const SOURCE = "git::ssh://git@git.example.com/org/repo.git//rb"
    /** A clone that writes `rb/runbook.mdx` and `rb2/runbook.mdx` in its folder, over ssh, which takes no token. */
    const cloning = Layer.merge(
      makeTestGitClient({
        cloneSimple: (_url, dest) =>
          Effect.sync(() => {
            for (const name of ["rb", "rb2"]) {
              mkdirSync(path.join(dest, name), { recursive: true })
              writeFileSync(path.join(dest, name, "runbook.mdx"), "# Remote\n")
            }
          }),
      }),
      Layer.succeed(VcsCredentials, {
        ...NO_CREDENTIALS,
        detectProvider: () => Effect.succeed(undefined),
      }),
    )
    const clones = () => path.join(folder, "user data", "v1", "clones")
    /** The launch File > Open from URL… makes of `source`: a clone of it, waiting to open in place of the shown runbook. */
    const fromUrl = (source: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const later = yield* makeLaterLaunches()
          yield* openFromUrl(source, { later, clones: clones(), log: (line) => logged.push(line) })
          return yield* Queue.clear(later)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              cloning,
              ChildProcessSpawnerLive,
              ProcessEnvironmentLive,
              NodeFileSystemLive,
            ),
          ),
        ),
      )

    it("shows the session its source is open in when Open from URL… names it again, though its clone is another, and closes the runbook replaced", async () => {
      const other = one()
      const [again] = await fromUrl(SOURCE)
      const { sessions, shown } = await startApp(
        { argument: SOURCE, startedIn: folder },
        [{ argument: other, startedIn: folder }, ...(again === undefined ? [] : [again])],
        2,
        cloning,
      )
      // One session, on the clone the first launch made; Open from URL… made another, which no session is on.
      expect(sessions).toHaveLength(1)
      expect(sessions[0]?.file.startsWith(clones())).toBe(true)
      expect(again?.argument).toBeDefined()
      expect(again?.argument).not.toBe(sessions[0]?.file)
      expect(shown).toEqual(["shown", "shown"])
      expect(logged).toEqual([])
    })

    it("answers a later launch that names a source open already with its session, shows nothing for it, and opens another for a source that is not open", async () => {
      const other = one()
      const { sessions, shown } = await startApp(
        { argument: SOURCE, startedIn: folder },
        [
          { argument: SOURCE, startedIn: folder },
          { argument: SOURCE.replace("//rb", "//rb2"), startedIn: folder },
          // Shown once it opens, which is after the two above were.
          { argument: other, startedIn: folder },
        ],
        2,
        cloning,
      )
      // The first launch's session, the second source's, and the local one: the repeat opened none.
      expect(sessions).toHaveLength(3)
      expect(sessions[2]?.file).toBe(other)
      expect(shown).toEqual(["shown", "shown"])
      expect(logged).toEqual([])
    })
  })

  /**
   * The app's first launch and the files the OS asks it to open, as main
   * wires them: `before` is heard before `serveLaunch` takes the first
   * launch, and `after` once it has.
   */
  const withFiles = (
    first: Launch,
    before: ReadonlyArray<string>,
    after: ReadonlyArray<string> = [],
  ) =>
    Effect.runSync(
      Effect.gen(function* () {
        const later = yield* makeLaterLaunches()
        const files = makeFileLaunches(first, later, (line) => logged.push(line))
        for (const file of before) files.openFile(file)
        const taken = files.takeFirst()
        for (const file of after) files.openFile(file)
        return { first: taken, later: yield* Queue.clear(later) }
      }),
    )

  it("opens a file a cold start's double-click gives, in the place of the session the start would resume", async () => {
    await startApp({ argument: FIXTURE, startedIn: folder })
    // A start with nothing to open resumes that session...
    expect((await startApp({ startedIn: folder })).sessions.map(({ file }) => file)).toEqual([
      fixture,
    ])
    // ...and one a file opens does not.
    const { first, later } = withFiles({ startedIn: folder }, [one()])
    const { sessions, shown } = await startApp(first, later)
    expect(sessions.map(({ file }) => file)).toEqual([path.join(folder, "one.mdx")])
    expect(shown).toEqual([])
    expect(logged).toEqual([])
  })

  it("opens a file a running app is given beside the runbook it shows, and shows it", async () => {
    const { first, later } = withFiles({ argument: FIXTURE, startedIn: folder }, [], [one()])
    const { sessions, shown } = await startApp(first, later, 1)
    expect(sessions.map(({ file }) => file)).toEqual([fixture, path.join(folder, "one.mdx")])
    expect(shown).toEqual(["shown"])
    expect(logged).toEqual([])
  })
})

describe("followDropped", () => {
  it("opens only a drop the app's page sends: not one from a frame in it, another page in the window, a page gone, or another sender", () => {
    const shown = new FakeContents()
    const dropped = (file: string) => ({ path: path.join(os.tmpdir(), file), files: 1 })
    const said: Array<string> = []
    const waiting = Effect.runSync(
      Effect.gen(function* () {
        const later = yield* makeLaterLaunches()
        followDropped(shown, PAGE, later, (line) => said.push(line))
        const send = (frame: FakeFrame | null, file: string, sender: unknown = shown) =>
          shown.ipc.emit(DROP, { sender, senderFrame: frame }, dropped(file))
        send(shown.mainFrame, "page.mdx")
        send({ ...mainFrame(2), parent: shown.mainFrame }, "iframe.mdx")
        send({ ...shown.mainFrame, detached: true }, "gone.mdx")
        send(null, "no-frame.mdx")
        send(shown.mainFrame, "other-sender.mdx", new FakeContents())
        shown.mainFrame = mainFrame(1, "https://example.com/")
        send(shown.mainFrame, "elsewhere.mdx")
        return yield* Queue.clear(later)
      }),
    )
    expect(waiting.map(({ argument }) => argument)).toEqual([path.join(os.tmpdir(), "page.mdx")])
    expect(said).toEqual([])
  })
})

describe("isAppPage", () => {
  const event = (frame: FakeFrame | null, sender: unknown) => ({ sender, senderFrame: frame })
  it("accepts the main frame the window shows, at the app's page", () => {
    const shown = new FakeContents()
    expect(isAppPage(event(shown.mainFrame, shown), shown, PAGE)).toBe(true)
  })
  it("refuses a dev server's page in a build, and the build's page under a dev server", () => {
    const shown = new FakeContents()
    shown.mainFrame = mainFrame(1, "http://localhost:5173/")
    expect(isAppPage(event(shown.mainFrame, shown), shown, PAGE)).toBe(false)
    expect(isAppPage(event(shown.mainFrame, shown), shown, new URL("http://localhost:5173"))).toBe(
      true,
    )
  })
})
