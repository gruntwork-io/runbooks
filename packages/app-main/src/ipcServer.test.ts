import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
  type Scope,
  Stream,
} from "effect"
import { type Rpc, RpcClient, type RpcMessage, RpcSerialization, type RpcServer } from "effect/rpc"
import * as registry from "@runbooks/blocks"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { ConfigError } from "@runbooks/core/document/configError"
import { MAX_RUNBOOK_BYTES } from "@runbooks/core/document/load"
import { NOT_A_RUNBOOK } from "@runbooks/core/document/runbookFile"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineClient,
  EngineProtocol,
  fileIn,
  Forbidden,
  recentSessionsOf,
  RunbookUnreadable,
  SessionBusy,
  SessionId,
  SessionsUnreadable,
  UnknownSession,
  type WatchMode,
} from "@runbooks/core/protocol"
import type { GitClient } from "@runbooks/core/services/GitClient"
import { SessionDatabase } from "@runbooks/core/services/SessionDatabase"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { nodeSessionDatabase } from "@runbooks/platform-node/layers/NodeSessionDatabase"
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
  followDropped,
  type Launch,
  type LaunchBox,
  type Launches,
  makeFileLaunches,
  makeLaterLaunches,
  MAX_NOTICE_LINE,
  MAX_WAITING_LAUNCHES,
  openFromUrl,
  serveLaunch,
  waitToOpen,
} from "./launch.ts"
import { type LaunchNotices, makeLaunchNotices, type NotOpenedNotice } from "./launchNotices.ts"

const PAGE = new URL("runbooks-app://window/index.html")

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

class FakeContents extends EventEmitter {
  readonly ipc = new EventEmitter()
  mainFrame = mainFrame()
  destroyed = false
  type = "window"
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
  navigate(frame: FakeFrame = mainFrame(this.mainFrame.routingId)) {
    this.mainFrame = frame
    this.page = undefined
    this.emit("did-navigate")
  }
  fromFrame(frame: FakeFrame | null, message: unknown, sender: unknown = this) {
    this.ipc.emit(FROM_PAGE, { sender, senderFrame: frame }, message)
  }
}

let folder: string
let contents: FakeContents
let logged: string[]
let told: LaunchBox[]
let kept: NotOpenedNotice[]
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-ipc-server-")))
  contents = new FakeContents()
  logged = []
  told = []
  kept = []
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

interface Seen {
  readonly taken: Array<[number, RpcMessage.FromClientEncoded]>
  readonly sent: Array<[number, RpcMessage.FromServerEncoded]>
}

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
              watch: "off",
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

const exitOf = (requestId: string, value: string): RpcMessage.FromServerEncoded => ({
  _tag: "Exit",
  requestId,
  exit: { _tag: "Success", value },
})

const { codecFor } = RpcSerialization.json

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

const until = (ready: () => boolean) =>
  Effect.promise(async () => {
    for (let waited = 0; !ready(); waited += 5) {
      if (waited > 2000) throw new Error("It did not happen within two seconds.")
      await Bun.sleep(5)
    }
  })

const settle = Effect.promise(() => Bun.sleep(50))

const answered = (heard: RpcMessage.FromServerEncoded[], id: string) =>
  heard.some(
    (message) =>
      message._tag === "Exit" && message.requestId === id && message.exit._tag === "Success",
  )

const chunks = (heard: RpcMessage.FromServerEncoded[], id: string) =>
  heard.filter((message) => message._tag === "Chunk" && message.requestId === id)

const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined

const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/end-to-end")

describe("the engine over IPC", () => {
  it("answers the app's page, whose commands are a person's", async () => {
    const result = await withServer(() =>
      Effect.gen(function* () {
        contents.navigate()
        const client = yield* pageClient()
        const settings = yield* client.GetSettings()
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
    // Each page's client numbers requests from 0, so a late answer to the old page carries the new page's first id.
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

  it("fails a call whose handler dies with its defect, and the page's other calls and streams go on", async () => {
    const result = await withProtocol((protocol) =>
      Effect.gen(function* () {
        const held = yield* Deferred.make<void>()
        const waiting = path.join(folder, "waits")
        const launches = EngineProtocol.toLayerHandler("LaunchRunbook", (payload) =>
          payload.path === waiting
            ? Effect.andThen(
                Deferred.await(held),
                Effect.fail(new RunbookUnreadable({ path: waiting, message: "answered" })),
              )
            : Effect.die(new RangeError("the handler broke")),
        )
        yield* serveEngineToPage(protocol).pipe(
          Effect.provide(launchEngine(launches)),
          Effect.forkScoped,
        )
        contents.navigate()
        const client = yield* pageClient()
        const themes: string[] = []
        const stream = yield* client.WatchSettings().pipe(
          Stream.map((view) => view.settings.theme),
          Stream.tap((theme) => Effect.sync(() => themes.push(theme))),
          Stream.takeUntil((theme) => theme === "dark"),
          Stream.runDrain,
          Effect.forkScoped,
        )
        const call = yield* Effect.forkScoped(client.LaunchRunbook({ path: waiting }))
        yield* until(() => themes.length === 1)

        const died = yield* Effect.exit(client.LaunchRunbook({ path: path.join(folder, "dies") }))
        const changed = yield* client.ChangeSettings({ changes: { theme: "dark" } })
        yield* Deferred.succeed(held, undefined)
        return {
          died: failureOf(died),
          changed: changed._tag,
          stream: failureOf(yield* Fiber.await(stream)),
          themes: themes.slice(1),
          call: failureOf(yield* Fiber.await(call)),
        }
      }),
    )
    expect(result.died).toMatchObject({ name: "RangeError", message: "the handler broke" })
    expect(result.changed).toBe("Changed")
    expect(result.stream).toBeUndefined()
    expect(result.themes).toEqual(["dark"])
    expect(result.call).toMatchObject({ _tag: "RunbookUnreadable", message: "answered" })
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

const FORM = Object.keys(registry).find((tag) =>
  blocksOf(registry, tag).some(
    (block) => block.class === "form" && block.ignoredSettings !== undefined,
  ),
)

const launchEngine = (
  launchRunbook?: Layer.Layer<Rpc.Handler<"LaunchRunbook">>,
  {
    firstLaunch,
    cloning = GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
  }: {
    readonly firstLaunch?: LaunchNotices["service"]
    readonly cloning?: Layer.Layer<GitClient>
  } = {},
) => {
  const engine = Layer.mergeAll(
    appEngine({
      watch: "off",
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
    makeTestEnvironment(),
  )
  return launchRunbook === undefined ? engine : Layer.merge(engine, launchRunbook)
}

const recordingLaunches = (asked: unknown[]) =>
  EngineProtocol.toLayerHandler("LaunchRunbook", (payload) => {
    asked.push(payload)
    return Effect.fail(new RunbookUnreadable({ path: payload.path ?? "", message: "recorded" }))
  })

const launchesOf = (
  first: Launch | undefined,
  later: Queue.Queue<Launch>,
  shown: string[] = [],
  watch: WatchMode = "notice",
  mayReplace: Launches["mayReplace"] = () => Effect.succeed(true),
): Launches => {
  const notices = makeLaunchNotices({
    later,
    log: (line) => logged.push(line),
    box: (box) => told.push(box),
  })
  return {
    takeFirst: () => first,
    later,
    watch,
    mayReplace,
    clones: path.join(folder, "user data", "v1", "clones"),
    log: (line) => logged.push(line),
    show: () => shown.push("shown"),
    notices: {
      ...notices,
      failed: (launch, failure) => {
        kept.push(failure.notice)
        notices.failed(launch, failure)
      },
    },
  }
}

/** As main's launches are once the window's page didn't load: each failure is a box. */
const withNoPage = (launches: Launches): Launches => {
  launches.notices.noPage()
  return launches
}

const asPerson = <A, E>(
  first: Launch,
  use: (
    person: EngineClient,
    app: {
      readonly later: Queue.Queue<Launch>
      readonly launches: Launches
      readonly shown: string[]
    },
  ) => Effect.Effect<A, E, Effect.Services<ReturnType<typeof makeInProcessClient>>>,
  mayReplace?: Launches["mayReplace"],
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
        const later = yield* makeLaterLaunches()
        const shown: string[] = []
        const launches = launchesOf(first, later, shown, "notice", mayReplace)
        return yield* Effect.gen(function* () {
          yield* Effect.forkScoped(serveLaunch(protocol, launches))
          const person = yield* makeInProcessClient("person")
          return yield* use(person, { later, launches, shown })
        }).pipe(Effect.provide(launchEngine(undefined, { firstLaunch: launches.notices.service })))
      }),
    ).pipe(Effect.timeout("5 seconds")),
  )

describe("opening another runbook in the place of the one on screen", () => {
  const onScreen = () => path.join(folder, "on.mdx")
  const another = () => path.join(folder, "another.mdx")

  beforeEach(() => {
    writeFileSync(onScreen(), "# On screen\n")
    writeFileSync(another(), "# Another\n")
  })

  const recording = (answer: boolean) => {
    const asked: SessionId[] = []
    const mayReplace: Launches["mayReplace"] = (_client, session) =>
      Effect.sync(() => {
        asked.push(session)
        return answer
      })
    return { asked, mayReplace }
  }

  const launching = (
    launch: (person: EngineClient) => Effect.Effect<Launch, unknown>,
    answer: boolean,
  ) => {
    const { asked, mayReplace } = recording(answer)
    return asPerson(
      { argument: onScreen(), startedIn: folder },
      (person, { later, launches, shown }) =>
        Effect.gen(function* () {
          withNoPage(launches)
          while ((yield* person.ListSessions()).length === 0) yield* Effect.sleep(5)
          const next = yield* launch(person)
          const before = yield* person.ListSessions()
          const savedBefore = yield* person.ListSavedSessions({})
          const gone = path.join(folder, "gone")
          waitToOpen(later, next, launches.log)
          waitToOpen(later, { argument: gone, startedIn: undefined }, launches.log)
          yield* until(() => told.some(({ message }) => message.endsWith(gone)))
          const after = yield* person.ListSessions()
          return {
            asked,
            shown: [...shown],
            open: after.map((session) => session.path),
            refused: told.slice(0, -1).map(({ message }) => message),
            before,
            after,
            savedBefore,
            savedAfter: yield* person.ListSavedSessions({}),
          }
        }),
      mayReplace,
    )
  }

  const inPlace = (argument: string, over: Partial<Launch> = {}) =>
    Effect.succeed<Launch>({ argument, startedIn: undefined, inPlace: true, ...over })

  it.each<[string, Partial<Launch>]>([
    ["File > Open Runbook…", {}],
    ["a dropped file", { dropped: { files: 1 } }],
    ["Open from URL…", { remote: "https://example.com/r", source: "https://example.com/r" }],
  ])("asks once about the session on screen for %s, and replaces it", async (_, over) => {
    const { asked, before, open, shown } = await launching(() => inPlace(another(), over), true)
    expect(asked).toEqual([before[0]!.session])
    expect(open).toEqual([another()])
    expect(shown).toEqual(["shown"])
  })

  it("opens and closes nothing once the person keeps what runs", async () => {
    const seen = await launching(() => inPlace(another()), false)
    expect(seen.asked).toHaveLength(1)
    expect(seen.after).toEqual(seen.before)
    expect(seen.savedAfter).toEqual(seen.savedBefore)
    expect(seen.shown).toEqual([])
    expect(seen.refused).toEqual([])
  })

  it("asks about the runbook on screen once it has changed on disk", async () => {
    const { asked } = await launching(() => {
      writeFileSync(onScreen(), "# Changed\n")
      return inPlace(onScreen())
    }, false)
    expect(asked).toHaveLength(1)
  })

  it("doesn't ask when the runbook on screen is opened again", async () => {
    const { asked, open } = await launching(() => inPlace(onScreen()), false)
    expect(asked).toEqual([])
    expect(open).toEqual([onScreen()])
  })

  it("doesn't ask about a runbook that has errors, and says why it can't be opened", async () => {
    writeFileSync(another(), "# Broken\n\n[click](javascript:alert(1))\n")
    const { asked, open, refused } = await launching(() => inPlace(another()), false)
    expect(asked).toEqual([])
    expect(open).toEqual([onScreen()])
    expect(refused).toEqual([`Runbooks could not open ${another()}`])
  })

  it("doesn't ask about a file that isn't there, and says so", async () => {
    const missing = path.join(folder, "missing.mdx")
    const { asked, refused } = await launching(() => inPlace(missing), false)
    expect(asked).toEqual([])
    expect(refused).toEqual([`Runbooks could not open ${missing}`])
  })

  it("doesn't ask about a launch that opens beside the runbook on screen", async () => {
    const { asked, open } = await launching(() => inPlace(another(), { inPlace: false }), false)
    expect(asked).toEqual([])
    expect(open).toEqual([onScreen(), another()])
  })

  it("doesn't ask about a saved session, which Open Recent has asked about", async () => {
    const { asked, open } = await launching(
      (person) =>
        Effect.gen(function* () {
          const opened = yield* person.OpenSession({ path: another() })
          if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
          yield* person.CloseSession({ session: opened.session.session })
          const session = { id: opened.session.session, name: "brave-badger", path: another() }
          return { session, startedIn: undefined, inPlace: true }
        }),
      false,
    )
    expect(asked).toEqual([])
    expect(open).toEqual([another()])
  })

  it("takes down the dialog of a Try again once the person keeps what runs, and still says what else didn't open", async () => {
    const { asked, mayReplace } = recording(false)
    const late = path.join(folder, "late.mdx")
    await asPerson(
      { argument: onScreen(), startedIn: folder },
      (person, { later, launches }) =>
        Effect.gen(function* () {
          while ((yield* person.ListSessions()).length === 0) yield* Effect.sleep(5)
          const open = (argument: string) =>
            waitToOpen(later, { argument, startedIn: undefined, inPlace: true }, launches.log)
          open(late)
          open(path.join(folder, "gone.mdx"))
          yield* until(() => kept.length === 2)
          writeFileSync(late, "# Late\n")
          launches.notices.retry()
          const notice = () => Effect.runSync(launches.notices.service.notice)
          yield* until(() => notice()?._tag !== "NotOpened")
          expect(notice()).toEqual({ _tag: "OthersNotOpened", count: 1 })
          expect((yield* person.ListSessions()).map((s) => s.path)).toEqual([onScreen()])
        }),
      mayReplace,
    )
    expect(asked).toHaveLength(1)
  })
})

describe("a runbook the launch names", () => {
  const listFirst = (
    argument: string,
    launchRunbook?: Layer.Layer<Rpc.Handler<"LaunchRunbook">>,
    watch?: WatchMode,
    launchedFrom?: string,
    remote?: string,
    cloning?: Layer.Layer<GitClient>,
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
    const cloning = makeTestGitClient({
      cloneSimple: (_url, dest) =>
        Effect.sync(() => {
          mkdirSync(path.join(dest, "rb"), { recursive: true })
          writeFileSync(path.join(dest, "rb", "runbook.mdx"), "# Remote\n")
        }),
    })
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

  it("is not open when nothing is at its path, and main says so, and tells the window its parts", async () => {
    const sessions = await listFirst("missing")
    expect(sessions).toEqual([])
    const missing = path.join(folder, "missing")
    expect(logged).toEqual([
      `Runbooks could not open ${missing}: there is no file or folder there.`,
    ])
    expect(kept).toEqual([
      {
        _tag: "NotOpened",
        name: "missing",
        from: missing,
        reason: { _tag: "Missing" },
        retry: "offered",
      },
    ])
    expect(told).toEqual([])
  })

  it("gives the page why it did not open until it is closed, through the engine main serves it", async () => {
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
          const launches = launchesOf({ argument: "missing", startedIn: folder }, later)
          yield* serveLaunch(protocol, launches).pipe(
            Effect.provide(launchEngine(undefined, { firstLaunch: launches.notices.service })),
            Effect.forkScoped,
          )
          const first = yield* client.GetLaunchNotice()
          const again = yield* client.GetLaunchNotice()
          launches.notices.close()
          return [first, again, yield* client.GetLaunchNotice()]
        }),
      ),
    )
    expect(taken).toEqual([kept[0]!, kept[0]!, null])
  })

  it("takes the notice back and tells the window, once the runbook on screen is mended and opened again", async () => {
    const file = path.join(folder, "launch-me.mdx")
    const broken = "# Broken\n\n[click](javascript:alert(1))\n"
    const mended = "# Launch me\n"
    writeFileSync(file, mended)
    await asPerson({ argument: file, startedIn: folder }, (person, { later, launches, shown }) =>
      Effect.gen(function* () {
        while ((yield* person.ListSessions()).length === 0) yield* Effect.sleep(5)
        const commands = yield* person.WatchWindowCommands(undefined, { asQueue: true })
        for (;;) {
          yield* person.SendWindowCommand({ command: "find" })
          const first = Queue.take(commands).pipe(Effect.timeoutOption("100 millis"))
          if (Option.isSome(yield* first)) break
        }
        const open = () => waitToOpen(later, { argument: file, startedIn: folder }, launches.log)
        const asked = Effect.fnUntraced(function* (there: boolean) {
          for (;;) {
            const { command } = yield* Queue.take(commands)
            if (command !== "launchNotice") continue
            const notice = yield* person.GetLaunchNotice()
            if ((notice !== null) === there) return notice
          }
        })
        for (const mend of [() => launches.notices.retry(), open]) {
          writeFileSync(file, broken)
          open()
          expect(yield* asked(true)).toMatchObject({ name: "launch-me.mdx" })
          writeFileSync(file, mended)
          mend()
          expect(yield* asked(false)).toBeNull()
        }
        expect(shown).toEqual([])
      }),
    )
  })

  it("tells the window the engine's errors, and the file their places are told against", async () => {
    const runbook = path.join(folder, "refused.mdx")
    writeFileSync(runbook, "# Refused\n\n[click](javascript:alert(1))\n")
    await listFirst(runbook)
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({
      name: "refused.mdx",
      from: runbook,
      runbook,
      retry: "offered",
      reason: {
        _tag: "Invalid",
        count: 1,
        errors: [{ location: { file: runbook, span: { start: { line: 3, column: 1 } } } }],
      },
    })
  })

  it.each([
    ["its file", "real/runbook.mdx"],
    ["its folder", "real"],
    ["a symbolic link to its folder", "linked"],
    ["its file through a symbolic link to its folder", "linked/runbook.mdx"],
  ])(
    "tells the window one error for a file two blocks name, under the runbook's folder, opened by %s",
    async (_, argument) => {
      mkdirSync(path.join(folder, "real", "vars"), { recursive: true })
      writeFileSync(
        path.join(folder, "real", "runbook.mdx"),
        `<${FORM} id="a" path="vars/boilerplate.yml" />\n\n<${FORM} id="b" path="./vars" />\n`,
      )
      writeFileSync(
        path.join(folder, "real", "vars", "boilerplate.yml"),
        `variables:\n  - name: ${"n".repeat(101)}\n`,
      )
      symlinkSync("real", path.join(folder, "linked"))
      await listFirst(argument)
      const notice = kept[0]!
      if (notice.reason._tag !== "Invalid") throw new Error(notice.reason._tag)
      expect(notice.reason.count).toBe(1)
      expect(
        notice.reason.errors.map(({ location }) => fileIn(location.file, notice.runbook!)),
      ).toEqual(["vars/boilerplate.yml"])
    },
  )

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
          const launches = withNoPage(
            launchesOf(
              first === undefined ? undefined : { argument: first, startedIn: folder },
              waiting,
              shown,
              watch,
            ),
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
    const sessions = await asPerson(
      { argument: FIXTURE, startedIn: folder },
      (person, { later, launches, shown }) =>
        Effect.gen(function* () {
          const listed = Effect.map(person.ListSessions(), (all) => all.map((s) => s.path))
          while ((yield* listed).length === 0) yield* Effect.sleep(5)
          yield* person.ChangeSettings({ changes: { agentAccess: true } })
          yield* (yield* makeInProcessClient("agent")).OpenSession({ path: agents })
          waitToOpen(later, { argument: one, startedIn: folder, inPlace: true }, launches.log)
          yield* until(() => shown.length === 1)
          yield* settle
          return yield* listed
        }),
    )
    expect(sessions).toEqual([agents, one])
    expect(logged).toEqual([])
  })

  const resumeSaved = (resume: (saved: SessionId) => Launch) =>
    asPerson({ argument: FIXTURE, startedIn: folder }, (person, { later, launches, shown }) =>
      Effect.gen(function* () {
        withNoPage(launches)
        const listed = Effect.map(person.ListSessions(), (all) => all.map((s) => s.path))
        while ((yield* listed).length === 0) yield* Effect.sleep(5)
        const other = path.join(folder, "other.mdx")
        writeFileSync(other, "# Other\n")
        const opened = yield* person.OpenSession({ path: other })
        if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
        yield* person.CloseSession({ session: opened.session.session })
        waitToOpen(later, resume(opened.session.session), launches.log)
        yield* until(() => shown.length === 1 || told.length === 1)
        yield* settle
        return { sessions: yield* listed, shown: [...shown] }
      }),
    )

  it("resumes the saved session a launch names, in place of the runbook shown, which closes", async () => {
    const { sessions, shown } = await resumeSaved((saved) => ({
      session: { id: saved, name: "brave-badger", path: path.join(folder, "other.mdx") },
      startedIn: undefined,
      inPlace: true,
    }))
    expect(sessions).toEqual([path.join(folder, "other.mdx")])
    expect(shown).toEqual(["shown"])
    expect(logged).toEqual([])
  })

  it("keeps the runbook shown, and one notice of the errors, when the saved session's runbook has one by now", async () => {
    const saved = path.join(folder, "other.mdx")
    const { sessions, shown } = await resumeSaved((id) => {
      writeFileSync(saved, "# Other\n\n[click](javascript:alert(1))\n")
      return {
        session: { id, name: "brave-badger", path: saved },
        startedIn: undefined,
        inPlace: true,
      }
    })
    expect(sessions).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(shown).toEqual([])
    expect(kept).toMatchObject([
      {
        name: "other.mdx",
        runbook: saved,
        reason: { _tag: "Invalid", count: 1 },
        retry: "offered",
      },
    ])
  })

  it("says in a box that a session it names is no longer saved, and keeps the runbook shown", async () => {
    const { sessions, shown } = await resumeSaved(() => ({
      session: {
        id: Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70"),
        name: "gone-goose",
        path: "/work/gone/runbook.mdx",
      },
      startedIn: undefined,
      inPlace: true,
    }))
    expect(sessions).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(shown).toEqual([])
    expect(told.map(({ type, message, detail }) => [type, message, detail])).toEqual([
      ["error", "Runbooks could not open the session", "It is no longer saved."],
    ])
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

  it("says in a box why one did not open: nothing there, a folder with no runbook, or the runbook's errors", async () => {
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

  it("says in a box the first 10 of a runbook's errors, and how many more the log has", async () => {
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
    expect(logged.filter((line) => line.startsWith(`  ${refused}:`))).toHaveLength(links)
  })

  it("counts every error of a refused runbook that has more than 100, not the lines it lists", async () => {
    const refused = path.join(folder, "refused.mdx")
    writeFileSync(
      refused,
      `# Refused\n\n${Array.from({ length: 130 }, (_, i) => `[l${i}](javascript:alert(${i}))`).join("\n\n")}\n`,
    )
    await serveLater(
      FIXTURE,
      [{ argument: refused, startedIn: folder, inPlace: true }],
      () => told.length === 1,
    )
    expect(told[0]?.detail.split("\n").at(-1)).toBe("…and 120 more.")
  })

  it("says in a box each line cut to its first 300 characters, and how many it cut, while the log has it whole", async () => {
    // A block's name is quoted at 60 characters, so the path, with its 204-byte file name, makes the line long.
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

  // A notice line is cut at 300 characters; the message says what to do first and fits below a path of 200.
  it.each([
    ["list items", `# T\n\n${"- a\n".repeat(5_001)}`, "Split the runbook"],
    ["link, emphasis and table characters", `# T\n\n${"*a ".repeat(3_001)}`, "Split the runbook"],
    [
      "expressions",
      `<Run id="a" args={[\n${"1,\n".repeat(16_000)}1]} />\n`,
      "Move the values of the `{...}` expressions up to here into a file a block names.",
    ],
    ["levels of quotes", `# T\n\n${"> ".repeat(101)}x\n`, "Flatten the runbook"],
    [
      "levels of brackets in an expression",
      `<Run id="a" args={${"[".repeat(101)}${"]".repeat(101)}} />\n`,
      "Flatten the runbook",
    ],
  ])(
    "says in a box, of a runbook of too many %s, what to do, uncut below a path of 200",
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
      expect(said.length).toBeLessThanOrEqual(
        MAX_NOTICE_LINE - 200 - `:${MAX_RUNBOOK_BYTES}:${MAX_RUNBOOK_BYTES}: `.length,
      )
    },
  )

  it("says in a box a path and its errors with each invisible character, tab and line break marked", async () => {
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

  it("says in a box each line redacted before it is marked and cut, and counts exactly what it cut", async () => {
    const token = "ghp_" + "a".repeat(36)
    // Only the Authorization header rule takes this one out.
    const header = "opaque-header-value-0123"
    const startOf = (length: number) =>
      `${folder}/${Array.from({ length: length - folder.length - 1 }, (_, at) => (at % 64 === 63 ? "/" : "x")).join("")}`
    const rows: ReadonlyArray<readonly [string, string, string]> = [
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

  it("refuses a dropped file that isn't a runbook by its name, and says so in a box", async () => {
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
        detail: REFUSED,
      },
    ])
    expect(logged).toEqual([`Runbooks could not open ${notes}: ${REFUSED}`])
  })

  const REFUSED =
    "This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a runbook.mdx."

  const refusal = (file: string) => ({
    type: "error" as const,
    message: `Runbooks could not open ${file}`,
    detail: REFUSED,
  })

  it.each([
    ["a file the running app is given by the system", { startedIn: undefined }],
    ["File > Open Runbook…", { startedIn: undefined, inPlace: true }],
    ["a second start's arguments", { startedIn: "" }],
  ])("refuses, for %s, a file that isn't a runbook, and opens no session", async (_way, launch) => {
    const notes = path.join(folder, "todo.txt")
    writeFileSync(notes, "# Todo\n")
    const { sessions, shown } = await serveLater(
      FIXTURE,
      [{ argument: notes, ...launch }],
      () => told.length === 1,
    )
    expect(sessions).toEqual([path.join(FIXTURE, "runbook.mdx")])
    expect(shown).toEqual([])
    expect(told).toEqual([refusal(notes)])
  })

  it("says in a box, too, why the file the app starts with isn't a runbook, and saves no session of it", async () => {
    const notes = path.join(folder, "todo.txt")
    writeFileSync(notes, "# Todo\n")
    const empty = path.join(folder, "empty")
    mkdirSync(empty)
    const other = path.join(folder, "notes.txt")
    writeFileSync(other, "# Notes\n")
    const { sessions } = await serveLater(
      notes,
      [empty, other].map((argument) => ({ argument, startedIn: folder, launchedFrom: folder })),
      () => told.length === 3,
    )
    expect(sessions).toEqual([])
    expect(told).toEqual([refusal(notes), expect.anything(), refusal(other)])
    expect(kept).toMatchObject([
      { name: "todo.txt", from: notes, reason: { _tag: "NotARunbook" }, retry: "none" },
      { name: "empty", reason: { _tag: "NoRunbookInFolder" } },
      { name: "notes.txt" },
    ])
    const saved = await asPerson({ startedIn: folder, launchedFrom: "/work/elsewhere" }, (person) =>
      person.ListSavedSessions({}),
    )
    expect(saved.sessions).toEqual([])
  })

  it("refuses the first of several dropped files that isn't a runbook, and says only that one was tried", async () => {
    const notes = path.join(folder, "todo.txt")
    writeFileSync(notes, "# Todo\n")
    await serveLater(
      FIXTURE,
      [{ argument: notes, startedIn: undefined, inPlace: true, dropped: { files: 2 } }],
      () => told.length === 1,
    )
    expect(told[0]?.detail).toBe(
      `${REFUSED}\nRunbooks opens one runbook at a time, so it tried only the first of the 2 files dropped.`,
    )
  })

  it("goes by the name it is given: capitals in the ending, a folder, and a symbolic link", async () => {
    const file = (name: string, text = "# A runbook\n") => {
      const at = path.join(folder, name)
      mkdirSync(path.dirname(at), { recursive: true })
      writeFileSync(at, text)
      return at
    }
    const link = (name: string, to: string) => {
      const at = path.join(folder, name)
      symlinkSync(to, at)
      return at
    }
    const upper = file("NOTES.MD")
    const inFolder = file("notes.txt.d/runbook.mdx")
    const linked = link("linked.mdx", file("real/linked.mdx"))
    const toOtherKind = link("other.mdx", file("plain.txt"))
    const toRunbook = link("linked.txt", file("real/target.mdx"))
    const { sessions } = await serveLater(
      undefined,
      [upper, path.dirname(inFolder), linked, toOtherKind, toRunbook].map((argument) => ({
        argument,
        startedIn: undefined,
      })),
      () => told.length === 1,
    )
    expect(sessions).toEqual([upper, inFolder, linked, toOtherKind])
    expect(told).toEqual([refusal(toRunbook)])
  })

  it("names a refused file with each character a reader doesn't see as its code point", async () => {
    const notes = path.join(folder, "to\u202Edo.txt")
    writeFileSync(notes, "# Todo\n")
    await serveLater(FIXTURE, [{ argument: notes, startedIn: undefined }], () => told.length === 1)
    expect(told).toEqual([refusal(path.join(folder, "to[U+202E]do.txt"))])
  })

  it("says of a file that isn't there, or can't be read, that and not that it is no runbook", async () => {
    const gone = path.join(folder, "gone.txt")
    const loop = path.join(folder, "loop.txt")
    symlinkSync("loop.txt", loop)
    const empty = path.join(folder, "empty.mdx")
    mkdirSync(empty)
    await serveLater(
      FIXTURE,
      [gone, loop, empty].map((argument) => ({ argument, startedIn: undefined })),
      () => told.length === 3,
    )
    expect(told.map(({ detail }) => detail)).toEqual([
      "There is no file or folder there.",
      expect.stringMatching(/^It can't be read: ELOOP/),
      "The folder has no runbook.mdx.",
    ])
  })

  it("opens a dropped .md file, a .MDX one, and a folder's runbook.mdx, and shows no box", async () => {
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

  it("opens the first of several files dropped together and says so, or says it tried only the first", async () => {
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
    expect(kept.at(-1)).toMatchObject({ dropped: 2 })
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
  const startApp = (
    first: Launch,
    later: ReadonlyArray<Launch> = [],
    shows = 0,
    cloning?: Layer.Layer<GitClient>,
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

  it("refuses a saved session of a file that isn't a runbook, however it is asked for, and keeps it until it is deleted", async () => {
    const todo = path.join(folder, "todo.txt")
    writeFileSync(todo, "# Water the plants\n")
    const launched = await startApp({ argument: one(), startedIn: folder, launchedFrom: folder })
    const { session } = launched.sessions[0]!
    const database = nodeSessionDatabase(path.join(folder, "user data", "v1", "sessions", "db"))
    const { name } = await Effect.runPromise(
      Effect.gen(function* () {
        const { session: read, putSession } = yield* SessionDatabase
        const row = Option.getOrThrow(yield* read(session))
        yield* putSession({ ...row, runbook: todo })
        return row
      }).pipe(Effect.provide(database)),
    )

    for (const launch of [
      { startedIn: folder, launchedFrom: folder },
      { session: { id: session, name, path: todo }, startedIn: undefined },
      { argument: todo, startedIn: folder },
    ])
      expect((await startApp(launch)).sessions).toEqual([])
    const notice: NotOpenedNotice = {
      _tag: "NotOpened",
      name: "todo.txt",
      from: todo,
      reason: { _tag: "NotARunbook" },
      retry: "none",
    }
    expect(kept).toEqual([notice, notice, notice])

    const elsewhere = { startedIn: folder, launchedFrom: "/work/elsewhere" }
    const asked = await asPerson(elsewhere, (person) =>
      Effect.gen(function* () {
        const byPath = { path: todo, launchedFrom: folder, watch: "notice" } as const
        return {
          launched: yield* person.LaunchRunbook(byPath),
          resumed: yield* person.ResumeSession({ session }),
          reset: yield* Effect.flip(person.ResetSession({ session })),
          open: yield* person.ListSessions(),
          saved: (yield* person.ListSavedSessions({})).sessions,
          deleted: yield* person.DeleteSavedSession({ session }),
          left: (yield* person.ListSavedSessions({})).sessions,
        }
      }),
    )
    const refused = { _tag: "Invalid", errors: [{ message: NOT_A_RUNBOOK }] }
    expect(asked).toMatchObject({ launched: refused, resumed: refused })
    expect(asked.reset).toEqual(new UnknownSession({ session }))
    expect(asked.open).toEqual([])
    expect(recentSessionsOf(asked.saved)).toMatchObject([{ session, name, path: todo }])
    expect(asked.deleted).toEqual({ _tag: "Deleted" })
    expect(asked.left).toEqual([])
  })

  it("shows the welcome screen, and says nothing, when no session was launched from its folder", async () => {
    await startApp({ argument: FIXTURE, startedIn: folder, launchedFrom: "/work/infra" })
    const { sessions } = await startApp({ startedIn: folder, launchedFrom: "/work/elsewhere" })
    expect(sessions).toEqual([])
    expect(logged).toEqual([])
  })

  it("opens no session, and says why, when the runbook of the one launched from its folder has an error by now", async () => {
    const file = one()
    await startApp({ argument: file, startedIn: folder, launchedFrom: "/work/infra" })
    writeFileSync(file, "# One\n\n[click](javascript:alert(1))\n")
    const { sessions } = await startApp({ startedIn: folder, launchedFrom: "/work/infra" })
    expect(sessions).toEqual([])
    expect(kept).toMatchObject([
      {
        name: "one.mdx",
        from: file,
        runbook: file,
        reason: { _tag: "Invalid", count: 1 },
        retry: "offered",
      },
    ])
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
        { argument: other, startedIn: folder },
        { argument: FIXTURE, startedIn: folder },
      ],
      2,
    )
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
    const cloning = makeTestGitClient({
      cloneSimple: (_url, dest) =>
        Effect.sync(() => {
          for (const name of ["rb", "rb2"]) {
            mkdirSync(path.join(dest, name), { recursive: true })
            writeFileSync(path.join(dest, name, "runbook.mdx"), "# Remote\n")
          }
        }),
    })
    const clones = () => path.join(folder, "user data", "v1", "clones")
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
              makeTestEnvironment(),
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
          { argument: other, startedIn: folder },
        ],
        2,
        cloning,
      )
      expect(sessions).toHaveLength(3)
      expect(sessions[2]?.file).toBe(other)
      expect(shown).toEqual(["shown", "shown"])
      expect(logged).toEqual([])
    })
  })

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
    expect((await startApp({ startedIn: folder })).sessions.map(({ file }) => file)).toEqual([
      fixture,
    ])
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

describe("what main writes to its standard error when a runbook doesn't open", () => {
  // Built at runtime so no credential-shaped literal sits in the source.
  const token = "ghp_" + "b".repeat(36)

  const written = (launch: Launch, overrides?: Layer.Layer<Rpc.Handler<"LaunchRunbook">>) =>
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
          yield* serveLaunch(protocol, launchesOf(launch, later)).pipe(
            Effect.provide(launchEngine(overrides)),
            Effect.forkScoped,
          )
          yield* Fiber.join(listed)
          return logged
        }),
      ),
    )
  const of = (argument: string): Launch => ({ argument, startedIn: folder })
  const session: Launch = {
    session: {
      id: SessionId.make("00000000-0000-7000-8000-000000000001"),
      name: "proud-garden",
      path: "/work/rb/runbook.mdx",
    },
    startedIn: undefined,
  }
  const answering = (answer: Effect.Effect<unknown, unknown>) =>
    Layer.mergeAll(
      EngineProtocol.toLayerHandler("LaunchRunbook", () => answer as never),
      EngineProtocol.toLayerHandler("ResumeSession", () => answer as never),
    ) as Layer.Layer<Rpc.Handler<"LaunchRunbook">>
  const could = (what: string, reason: string) => `Runbooks could not open ${what}: ${reason}`

  it("says of a path: nothing there, no runbook, not a runbook, or an unknown folder", async () => {
    mkdirSync(path.join(folder, "empty"))
    writeFileSync(path.join(folder, "to\u202Edo.txt"), "# Todo\n")
    const missing = `${token}-gone`
    expect(await written(of(missing))).toEqual([
      could(path.join(folder, "[REDACTED]-gone"), "there is no file or folder there."),
    ])
    logged = []
    expect(await written(of("empty"))).toEqual([
      could(path.join(folder, "empty"), "the folder has no runbook.mdx."),
    ])
    logged = []
    expect(await written(of("to\u202Edo.txt"))).toEqual([
      could(
        path.join(folder, "to\u202Edo.txt"),
        "This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a runbook.mdx.",
      ),
    ])
    logged = []
    expect(await written({ argument: "rb", startedIn: undefined })).toEqual([
      could(
        "rb",
        "the folder Runbooks was started in can't be read, so a relative path names nothing. Give the runbook's full path.",
      ),
    ])
  })

  it("says why a path can't be read", async () => {
    symlinkSync("loop", path.join(folder, "loop"))
    const at = path.join(folder, "loop", "runbook.mdx")
    const why = await stat(at).then(
      () => "",
      (error: Error) => error.message,
    )
    expect(await written(of("loop/runbook.mdx"))).toEqual([could(at, `it can't be read: ${why}`)])
  })

  it.each([
    [
      "an engine that can't read it",
      new RunbookUnreadable({ path: "/work/rb.mdx", message: `no ${token}` }),
      "/work/rb.mdx",
      "no [REDACTED]",
    ],
    [
      "an engine that refuses",
      new Forbidden({ command: "LaunchRunbook", origin: "agent", reason: "personOnly" }),
      "the runbook",
      "the engine refused LaunchRunbook from its caller (agent).",
    ],
  ])("says of %s", async (_, failure, what, reason) => {
    const lines = await written(of(FIXTURE), answering(Effect.fail(failure)))
    expect(lines).toEqual([could(what, reason)])
  })

  it.each([
    [
      "a session no longer saved",
      Effect.fail(new UnknownSession({ session: "gone" })),
      "the session",
      "it is no longer saved.",
    ],
    [
      "a session opening or closing",
      Effect.fail(
        new SessionBusy({ session: SessionId.make("00000000-0000-7000-8000-000000000001") }),
      ),
      "the session",
      "it is still opening or closing. Try again in a moment.",
    ],
    [
      "saved sessions that can't be read",
      Effect.fail(new SessionsUnreadable({ message: "disk" })),
      "the session",
      "the saved sessions can't be read: disk",
    ],
    [
      "a session an agent has",
      Effect.succeed({ _tag: "SessionOpen" }),
      "the session proud-garden",
      "an agent has it open, so it can't be opened here.",
    ],
  ])("says of %s", async (_, answer, what, reason) => {
    expect(await written(session, answering(answer))).toEqual([could(what, reason)])
  })

  it("says of a URL why in one line, without its credentials", async () => {
    const password = ["hunter", "2"].join("")
    expect(await written(of(`https://me:${password}@bitbucket.org/o/r/src/main/rb`))).toEqual([
      could(
        "https://bitbucket.org/o/r/src/main/rb",
        "unsupported URL format: use a GitHub or GitLab link to a runbook directory or runbook.mdx, or a source like github.com/org/repo//path/to/runbook?ref=main",
      ),
    ])
  })

  it("says of a fault of its own what it was", async () => {
    const dies = answering(Effect.die(new RangeError(`too deep ${token}`)))
    expect(await written(of(FIXTURE), dies)).toEqual([
      could(FIXTURE, "the engine failed: RangeError: too deep [REDACTED]"),
    ])
  })

  it("lists every error of a refused runbook whole, each on a line of its own", async () => {
    const at = (line: number, message: string) =>
      new ConfigError({
        code: "badProp",
        message,
        location: {
          file: "/work/rb.mdx",
          span: { start: { line, column: 2 }, end: { line, column: 3 } },
        },
      })
    const long = `${"x".repeat(1000)} ${token}`
    const errors = [
      at(1, long),
      at(1, long),
      at(2, "hidden \u202E"),
      ...Array.from({ length: 12 }, (_, n) => at(n + 3, `error ${n}`)),
    ]
    const lines = await written(
      { argument: FIXTURE, startedIn: folder },
      answering(Effect.succeed({ _tag: "Invalid", errors, warnings: [] })),
    )
    const runbook = path.join(FIXTURE, "runbook.mdx")
    expect(lines).toEqual([
      `Runbooks could not open ${runbook}:`,
      `  /work/rb.mdx:1:2: ${"x".repeat(1000)} [REDACTED]`,
      `  /work/rb.mdx:1:2: ${"x".repeat(1000)} [REDACTED]`,
      "  /work/rb.mdx:2:2: hidden \u202E",
      ...Array.from({ length: 12 }, (_, n) => `  /work/rb.mdx:${n + 3}:2: error ${n}`),
    ])
  })
})

describe("what the window is told of a runbook that didn't open", () => {
  // Built at runtime so no credential-shaped literal sits in the source.
  const token = "ghp_" + "c".repeat(36)

  const told_ = (launch: Launch, overrides?: Layer.Layer<Rpc.Handler<"LaunchRunbook">>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* makeIpcServerProtocol({
            contents,
            page: PAGE,
            log: (line) => logged.push(line),
          })
          contents.navigate()
          const later = yield* makeLaterLaunches()
          yield* serveLaunch(protocol, launchesOf(launch, later)).pipe(
            Effect.provide(launchEngine(overrides)),
            Effect.forkScoped,
          )
          yield* until(() => kept.length === 1)
          return kept[0]!
        }),
      ),
    )
  const answering = (answer: Effect.Effect<unknown, unknown>) =>
    Layer.mergeAll(
      EngineProtocol.toLayerHandler("LaunchRunbook", () => answer as never),
      EngineProtocol.toLayerHandler("ResumeSession", () => answer as never),
    ) as Layer.Layer<Rpc.Handler<"LaunchRunbook">>
  const failing = (failure: RunbookUnreadable | SessionsUnreadable) =>
    answering(Effect.fail(failure))
  const of = (argument: string): Launch => ({ argument, startedIn: folder })

  it("takes a secret out of the name, the path, the file and an error's text", async () => {
    const file = path.join(folder, `${token}.mdx`)
    writeFileSync(file, `# R\n\n<Run id="a" command="x" ${token}="1" />\n`)
    const notice = await told_(of(file))
    const clean = path.join(folder, "[REDACTED].mdx")
    expect(notice).toMatchObject({ name: "[REDACTED].mdx", from: clean, runbook: clean })
    expect(notice.reason._tag).toBe("Invalid")
    expect(JSON.stringify(notice)).not.toContain(token)
  })

  it("takes the credentials out of a URL that holds the marks a replacement reads", async () => {
    const url = (userinfo: string) => `https://${userinfo}example.com/a$&b$'c$1`
    const source = url(`someone:${["hunter", "2"].join("")}@`)
    const notice = await told_(
      { argument: FIXTURE, source, startedIn: folder },
      failing(new RunbookUnreadable({ path: FIXTURE, message: `can't read ${source}` })),
    )
    expect(notice.reason).toEqual({ _tag: "Failed", message: `can't read ${url("")}` })
    expect(JSON.stringify(notice)).not.toContain("hunter")
  })

  it("takes a secret out of the end of a line of 1,000 characters, which nothing cuts", async () => {
    const runbook = path.join(FIXTURE, "runbook.mdx")
    const long = `${"word ".repeat(200)}${token}`
    const notice = await told_(
      of(FIXTURE),
      answering(
        Effect.succeed({
          _tag: "Invalid",
          warnings: [],
          errors: [
            new ConfigError({
              code: "badProp",
              message: long,
              location: {
                file: runbook,
                span: { start: { line: 2, column: 1 }, end: { line: 2, column: 2 } },
              },
              expected: token,
              suggestion: token,
            }),
          ],
        }),
      ),
    )
    expect(notice.reason).toMatchObject({
      _tag: "Invalid",
      errors: [{ message: `${"word ".repeat(200)}[REDACTED]` }],
    })
    expect(JSON.stringify(notice)).not.toContain(token)
  })

  it("lists each error once, with all of them however many there are", async () => {
    const file = path.join(folder, "many.mdx")
    writeFileSync(
      file,
      `# R\n\n${Array.from({ length: 15 }, (_, i) => `[l${i}](javascript:alert(${i}))`).join("\n\n")}\n`,
    )
    const { reason } = await told_(of(file))
    expect(reason).toMatchObject({ _tag: "Invalid", count: 15 })
    expect(reason._tag === "Invalid" && reason.errors).toHaveLength(15)
  })

  it.each([
    [
      "a download that failed",
      new RunbookUnreadable({ path: "/x", message: `refused ${token}` }),
      { _tag: "Failed", message: "refused [REDACTED]" },
    ],
    [
      "a file the system can't read",
      new RunbookUnreadable({ path: "/x", message: "whole", said: `denied ${token}` }),
      { _tag: "Unreadable", message: "denied [REDACTED]" },
    ],
    [
      "a file gone before the engine read it",
      new RunbookUnreadable({ path: "/x", message: "whole", missing: true }),
      { _tag: "Missing" },
    ],
  ])("gives the parts of %s", async (_, failure, reason) => {
    expect((await told_(of(FIXTURE), failing(failure))).reason).toEqual(reason as never)
  })

  it("gives the parts of saved sessions that can't be read, for a session to resume", async () => {
    const notice = await told_(
      {
        session: {
          id: SessionId.make("00000000-0000-7000-8000-000000000001"),
          name: "proud-garden",
          path: path.join(folder, "rb", "runbook.mdx"),
        },
        startedIn: undefined,
      },
      failing(new SessionsUnreadable({ message: `disk ${token}` })),
    )
    expect(notice).toMatchObject({
      name: "rb",
      from: path.join(folder, "rb", "runbook.mdx"),
      reason: { _tag: "SessionsUnreadable", message: "disk [REDACTED]" },
    })
  })

  it("names the runbook when the engine itself fails", async () => {
    const notice = await told_(of(FIXTURE), answering(Effect.die(new RangeError("too deep"))))
    expect(notice).toMatchObject({
      name: path.basename(FIXTURE),
      from: FIXTURE,
      reason: { _tag: "Failed", message: "RangeError: too deep" },
      retry: "offered",
    })
  })

  it("says Try again failed when there is no session left to resume", async () => {
    const notice = await told_({ startedIn: folder, retryOf: Deferred.makeUnsafe() })
    expect(notice.reason).toEqual({ _tag: "Failed", message: "there is no session to resume." })
    expect(notice.retry).toBe("offered")
  })

  it("names a URL by its last part, without its credentials, and keeps the URL as given out of it", async () => {
    const password = ["hunter", "3"].join("")
    const source = `https://someone:${password}@example.com/org/repo/tree/main/walk?token=${token}`
    const notice = await told_(
      {
        argument: path.join(folder, "gone"),
        startedIn: undefined,
        remote: "https://example.com/org/repo/tree/main/walk",
        source,
      },
      failing(new RunbookUnreadable({ path: "/x", message: `could not read ${source}` })),
    )
    expect(notice).toMatchObject({
      name: "walk",
      from: "https://example.com/org/repo/tree/main/walk",
      remote: true,
    })
    expect(JSON.stringify(notice)).not.toMatch(new RegExp(`${password}|${token}`))
  })

  it("redacts a Remote message, and offers Try again for it", async () => {
    const notice = await told_(of("https://example.com/not/a/runbook"))
    expect(notice).toMatchObject({ reason: { _tag: "Remote" }, remote: true, retry: "offered" })
    kept = []
    const secret = await told_(of(`https://example.com/${token}`))
    expect(secret.reason).toMatchObject({ _tag: "Remote" })
    expect(JSON.stringify(secret)).not.toContain(token)
  })
})

describe("Try again, once its dialog is closed", () => {
  const SOURCE = "git::ssh://git@git.example.com/org/repo.git//rb"

  /** Serves `first`, each launch's open answered by a failure, and each clone made by `clone`. */
  const serving = <A>(
    first: Launch,
    clone: (dest: string) => Effect.Effect<void>,
    use: (served: {
      readonly launches: Launches
      readonly asked: unknown[]
      readonly open: (launch: Launch) => void
      readonly notice: () => unknown
    }) => Effect.Effect<A, unknown, Scope.Scope>,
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
          const later = yield* makeLaterLaunches()
          const launches = launchesOf(first, later)
          const asked: unknown[] = []
          const recorded = Layer.mergeAll(
            recordingLaunches(asked),
            EngineProtocol.toLayerHandler("ResumeSession", (payload) => {
              asked.push(payload)
              return Effect.fail(new SessionBusy({ session: payload.session }))
            }),
          )
          const cloning = makeTestGitClient({ cloneSimple: (_url, dest) => clone(dest) })
          yield* serveLaunch(protocol, launches).pipe(
            Effect.provide(
              launchEngine(recorded as Layer.Layer<Rpc.Handler<"LaunchRunbook">>, { cloning }),
            ),
            Effect.forkScoped,
          )
          yield* until(() => kept.length === 1)
          return yield* use({
            launches,
            asked,
            open: (launch) => void waitToOpen(later, launch, launches.log),
            notice: () => Effect.runSync(launches.notices.service.notice),
          })
        }),
      ),
    )
  const written = (dest: string) =>
    Effect.sync(() => {
      mkdirSync(path.join(dest, "rb"), { recursive: true })
      writeFileSync(path.join(dest, "rb", "runbook.mdx"), "# Remote\n")
    })
  const LAST = { argument: FIXTURE, startedIn: undefined }
  const last = { path: path.join(FIXTURE, "runbook.mdx"), watch: "notice" }

  it("stops the download, and what waited behind it opens at once", async () => {
    let clones = 0
    let stops = 0
    await serving(
      { argument: SOURCE, startedIn: folder },
      (dest) =>
        Effect.suspend(() =>
          clones++ === 0
            ? written(dest)
            : Effect.onInterrupt(Effect.never, () => Effect.sync(() => stops++)),
        ),
      ({ launches, asked, open, notice }) =>
        Effect.gen(function* () {
          launches.notices.retry()
          yield* until(() => clones === 2)
          open(LAST)
          launches.notices.close()
          yield* until(() => asked.length === 2)
          expect(stops).toBe(1)
          expect(asked[1]).toEqual(last)
          yield* until(() => kept.length === 2)
          expect(notice()).toMatchObject({ from: last.path })
        }),
    )
  })

  it.each([
    ["succeeds", (dest: string) => written(dest)],
    ["fails", () => Effect.die(new Error("the clone broke"))],
  ])("opens nothing and shows nothing when a download it can't stop %s", async (_, end) => {
    const gate = Deferred.makeUnsafe<void>()
    let clones = 0
    await serving(
      { argument: SOURCE, startedIn: folder },
      (dest) =>
        Effect.suspend(() =>
          clones++ === 0
            ? written(dest)
            : Effect.uninterruptible(Effect.andThen(Deferred.await(gate), end(dest))),
        ),
      ({ launches, asked, open, notice }) =>
        Effect.gen(function* () {
          launches.notices.retry()
          yield* until(() => clones === 2)
          launches.notices.close()
          yield* Deferred.succeed(gate, undefined)
          yield* settle
          expect(notice()).toBeNull()
          expect(kept).toHaveLength(1)
          open(LAST)
          yield* until(() => asked.length === 2)
          expect(asked[1]).toEqual(last)
        }),
    )
  })

  const saved = SessionId.make("00000000-0000-7000-8000-000000000002")
  it.each<[string, () => Launch]>([
    ["a file", () => ({ argument: FIXTURE, startedIn: folder })],
    [
      "a saved session",
      () => ({
        session: { id: saved, name: "proud-garden", path: path.join(folder, "rb.mdx") },
        startedIn: undefined,
      }),
    ],
  ])("doesn't open %s whose try waited its turn", async (_, first) => {
    const gate = Deferred.makeUnsafe<void>()
    let clones = 0
    const other = path.join(folder, "other.mdx")
    writeFileSync(other, "# Other\n")
    await serving(
      first(),
      (dest) =>
        Effect.andThen(
          Effect.sync(() => clones++),
          Effect.andThen(Deferred.await(gate), written(dest)),
        ),
      ({ launches, asked, open, notice }) =>
        Effect.gen(function* () {
          open({ argument: SOURCE, startedIn: folder })
          yield* until(() => clones === 1)
          launches.notices.retry()
          expect(notice()).toMatchObject({ retry: "running" })
          open({ argument: other, startedIn: undefined })
          launches.notices.close()
          yield* Deferred.succeed(gate, undefined)
          yield* until(() => asked.length === 3)
          expect(asked[1]).toMatchObject({ remote: SOURCE })
          expect(asked[2]).toEqual({ path: other, watch: "notice" })
        }),
    )
  })
})
