import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect"
import type { TestClock } from "effect/testing"
import {
  type ConfigureFields,
  LIMITS,
  type Method,
  Platform,
  type PluginEntry,
  PluginProcess,
  type PluginProtocol,
  Sha256,
  type StreamItem,
  type StreamMethod,
} from "@runbooks/core/plugin/transport"
import { onNotingClock } from "@runbooks/core/test-utils/notingClock"
import {
  CONTRACT_PROTOCOL,
  type PluginSubject,
  pluginProcessContract,
} from "@runbooks/core/test-utils/pluginProcessContract"
import { binaryName, nodePluginProcess } from "./NodePluginProcess.ts"

const sha256Of = (bytes: string | Uint8Array): Sha256 =>
  Schema.decodeUnknownSync(Sha256)(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"))

const STUB = path.join(import.meta.dirname, "..", "test-utils", "pluginStub.ts")
const STUB_SHA256 = sha256Of(readFileSync(STUB))

const PLATFORM = Schema.decodeUnknownSync(Platform)(
  `${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
)
const BINARY = binaryName("credential", "stub", PLATFORM)
const WHEN_MISSING = "Install the stub again."
const PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`

const pinned = (sha256: Partial<Record<Platform, Sha256>>): PluginEntry => ({
  name: "stub",
  kind: "credential",
  version: "0.0.0",
  sha256,
})

const pinnedText = (text: string) => [pinned({ [PLATFORM]: sha256Of(text) })]

/** A shell plugin starts faster than the stub, and can close its own standard output, which Bun cannot. */
const SHELL_CONFIGURED = `printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"1","driverVersion":"0.0.0","received":{},"pid":0}}'`

const Empty = Schema.Struct({})
const method = <P, R>(
  name: string,
  params: Schema.Codec<P, unknown>,
  result: Schema.Codec<R, unknown>,
  timeoutMillis?: number,
): Method<P, R> => ({
  name,
  params,
  result,
  ...(timeoutMillis === undefined ? {} : { timeoutMillis }),
})

const Configured = Schema.Struct({
  protocolVersion: Schema.String,
  driverVersion: Schema.String,
  received: Schema.Record(Schema.String, Schema.Unknown),
  pid: Schema.Int,
})

const echo = method(
  "echo",
  Schema.Struct({ word: Schema.String }),
  Schema.Struct({ word: Schema.String }),
)
const later = method(
  "later",
  Schema.Struct({ word: Schema.String, millis: Schema.Int }),
  Schema.Struct({ word: Schema.String }),
)
const env = method("env", Empty, Schema.Record(Schema.String, Schema.String))
const line = method(
  "line",
  Schema.Struct({ bytes: Schema.Int }),
  Schema.Struct({ pad: Schema.String }),
)
const hang = method("hang", Empty, Empty, 300)
const exit = method("exit", Schema.Struct({ code: Schema.Int, stderr: Schema.String }), Empty)
const flood = method("flood", Schema.Struct({ bytes: Schema.Int, tail: Schema.String }), Empty)
const child = method("child", Empty, Schema.Struct({ pid: Schema.Int }))
const remoteError = method(
  "remoteError",
  Schema.Struct({ kind: Schema.String, detail: Schema.String }),
  Empty,
)
const budget = method("budget", Empty, Empty, 1_500)
const count: StreamMethod<{ readonly n: number }, { readonly i: number }, { readonly n: number }> =
  {
    ...method("count", Schema.Struct({ n: Schema.Int }), Schema.Struct({ n: Schema.Int })),
    notification: { method: "count.tick", params: Schema.Struct({ i: Schema.Int }) },
  }

const sized: StreamMethod<
  { readonly groups: ReadonlyArray<ReadonlyArray<number>>; readonly char?: string },
  { readonly i: number },
  { readonly n: number }
> = {
  ...method(
    "sized",
    Schema.Struct({
      groups: Schema.Array(Schema.Array(Schema.Int)),
      char: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ n: Schema.Int }),
  ),
  notification: { method: "sized.tick", params: Schema.Struct({ i: Schema.Int }) },
}
const release = method("release", Empty, Empty)

const VIOLATIONS = [
  "unknownId",
  "notJson",
  "idAndMethod",
  "nullId",
  "notifyUnknown",
  "notifyCall",
] as const
const violating = (name: (typeof VIOLATIONS)[number]) => method(name, Empty, Empty)
const notifyWrong: StreamMethod<typeof Empty.Type, { readonly i: number }, { readonly n: number }> =
  {
    ...method("notifyWrong", Empty, Schema.Struct({ n: Schema.Int })),
    notification: { method: "count.tick", params: Schema.Struct({ i: Schema.Int }) },
  }
const PLUGIN_TEXT = /const PLUGIN_TEXT = "([^"]+)"/.exec(readFileSync(STUB, "utf8"))?.[1] ?? ""

const stubProtocol = (
  configureTimeoutMillis?: number,
): PluginProtocol<
  "invalidParams" | "stubbed" | "timedOut",
  ConfigureFields & { readonly stateDir: string },
  typeof Configured.Type
> => ({
  kind: "credential",
  errorKinds: ["invalidParams", "stubbed", "timedOut"],
  configure: method(
    "configure",
    Schema.Struct({
      protocolVersion: Schema.String,
      caller: Schema.String,
      callTimeoutsMillis: Schema.Record(Schema.String, Schema.Int),
      stateDir: Schema.String,
    }),
    Configured,
    configureTimeoutMillis,
  ),
  methods: [
    echo,
    later,
    env,
    line,
    hang,
    exit,
    flood,
    child,
    remoteError,
    budget,
    count,
    sized,
    release,
    notifyWrong,
    ...VIOLATIONS.map(violating),
  ],
})

let bin = ""
let runDir = ""
let started = ""
beforeEach(() => {
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-plugin-")))
  runDir = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-run-")))
  copyFileSync(STUB, path.join(bin, BINARY))
  chmodSync(path.join(bin, BINARY), 0o755)
  started = path.join(bin, "started")
})
afterEach(() => {
  rmSync(bin, { recursive: true, force: true })
  rmSync(runDir, { recursive: true, force: true })
})

const environment = (extra: Record<string, string> = {}) => ({
  PATH,
  HOME: bin, // so Bun never reads or writes the real HOME
  STUB_STARTED: started,
  ...extra,
})

const given = (extra?: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(environment(extra)).map(([name, value]) => [name, Redacted.make(value)]),
  )

const run = <A, E>(
  effect: Effect.Effect<A, E, PluginProcess | Scope.Scope>,
  plugins: ReadonlyArray<PluginEntry> = [pinned({ [PLATFORM]: STUB_SHA256 })],
  runFolders?: Set<string>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(
        nodePluginProcess({
          binDir: bin,
          runDir,
          ...(runFolders === undefined ? {} : { runFolders }),
          platform: PLATFORM,
          plugins,
          caller: "runbooks/test",
          whenMissing: WHEN_MISSING,
        }),
      ),
    ),
  )

const open = (extra?: Record<string, string>, protocol = stubProtocol()) =>
  Effect.gen(function* () {
    const plugins = yield* PluginProcess
    return yield* plugins.open(protocol, "stub", given(extra), (fields) => ({
      ...fields,
      stateDir: "/state",
    }))
  })

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** An orphan is reaped by init, not by this process, so there is no exit to wait for. */
const gone = async (pid: number) => {
  while (alive(pid)) await Bun.sleep(20)
  return true
}

const stubPid = () => Number(readFileSync(started, "utf8"))

/** Each SIGKILL this process sends until the scope closes, by the time of `clock`. */
const notedKills = (clock: TestClock.TestClock) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => {
        const kill = process.kill
        const kills: Array<{ readonly pid: number; readonly at: number }> = []
        process.kill = (pid, signal) => {
          if (signal === "SIGKILL") kills.push({ pid, at: clock.currentTimeMillisUnsafe() })
          return kill.call(process, pid, signal)
        }
        return { kill, kills }
      }),
      ({ kill }) =>
        Effect.sync(() => {
          process.kill = kill
        }),
    ),
    ({ kills }) => kills,
  )

describe("starting a plugin", () => {
  it("sends configure first, with the protocol version and the caller, then answers calls", async () => {
    const [configured, answer] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        return [session.configured, yield* session.call(echo, { word: "hello" })] as const
      }),
    )
    expect(configured.received).toMatchObject({
      protocolVersion: "1",
      caller: "runbooks/test",
      stateDir: "/state",
    })
    expect(answer).toEqual({ word: "hello" })
  })

  it("tells the plugin in configure how long it waits for each method, configure's own included", async () => {
    const protocol = stubProtocol(2_000)
    const configured = await run(Effect.map(open({}, protocol), (session) => session.configured))
    const limits = configured.received.callTimeoutsMillis
    expect(Object.keys(limits ?? {}).sort()).toEqual(
      [protocol.configure, ...protocol.methods].map(({ name }) => name).sort(),
    )
    expect(limits).toMatchObject({
      configure: 2_000,
      hang: 300,
      budget: 1_500,
      echo: LIMITS.callTimeoutMillis,
      count: LIMITS.callTimeoutMillis,
      sized: LIMITS.callTimeoutMillis,
    })
  })

  it("refuses a call to a method its protocol does not list", async () => {
    const ended = await run(
      Effect.flatMap(open(), (session) =>
        Effect.exit(session.call(method("unlisted", Empty, Empty), {})),
      ),
    )
    expect(Exit.isFailure(ended) && Cause.hasDies(ended.cause)).toBe(true)
  })

  it("matches each answer to its request by id, in whatever order they come", async () => {
    const answers = await run(
      Effect.flatMap(open(), (session) =>
        Effect.all(
          [
            session.call(later, { word: "first", millis: 200 }),
            session.call(later, { word: "second", millis: 0 }),
          ],
          { concurrency: "unbounded" },
        ),
      ),
    )
    expect(answers).toEqual([{ word: "first" }, { word: "second" }])
  })

  it("gives the plugin only the environment it is given, not this process's", async () => {
    process.env.RUNBOOKS_PLUGIN_TEST_APP_ONLY = "app"
    try {
      const seen = await run(
        Effect.flatMap(open({ GIVEN: "given" }), (session) => session.call(env, {})),
      )
      expect(seen).toEqual(environment({ GIVEN: "given" }))
    } finally {
      delete process.env.RUNBOOKS_PLUGIN_TEST_APP_ONLY
    }
  })

  it("refuses a binary whose SHA-256 is not the pinned one, starts nothing and keeps no copy", async () => {
    appendFileSync(path.join(bin, BINARY), "\n// changed after it was pinned\n")
    const actual = sha256Of(readFileSync(path.join(bin, BINARY)))
    const error = await run(Effect.flip(open()))
    expect(error).toMatchObject({
      _tag: "PluginHashMismatch",
      plugin: "stub",
      expected: STUB_SHA256,
      actual,
      binary: path.join(bin, BINARY),
      whenMissing: WHEN_MISSING,
    })
    expect(existsSync(started)).toBe(false)
    expect(readdirSync(runDir)).toEqual([])
  })

  it("refuses a plugin that is not pinned, not pinned for this platform, or has no binary", async () => {
    const notInstalled = {
      _tag: "PluginNotInstalled",
      plugin: "stub",
      platform: PLATFORM,
      binary: path.join(bin, BINARY),
      whenMissing: WHEN_MISSING,
    }
    expect(await run(Effect.flip(open()), [])).toMatchObject(notInstalled)
    const other = PLATFORM === "linux-amd64" ? "darwin-arm64" : "linux-amd64"
    expect(await run(Effect.flip(open()), [pinned({ [other]: STUB_SHA256 })])).toMatchObject(
      notInstalled,
    )
    rmSync(path.join(bin, BINARY))
    expect(await run(Effect.flip(open()))).toMatchObject(notInstalled)
    expect(readdirSync(runDir)).toEqual([])
  })

  it("finds a plugin by its kind and name: a driver of the same name is another binary", async () => {
    const driver: PluginEntry = { ...pinned({ [PLATFORM]: STUB_SHA256 }), kind: "driver" }
    const error = await run(Effect.flip(open()), [driver])
    expect(error).toMatchObject({ _tag: "PluginNotInstalled", plugin: "stub" })
  })

  it("fails with spawnFailed when the pinned binary cannot be run, and keeps no copy", async () => {
    const unrunnable = "#!/nonexistent/interpreter\n"
    writeFileSync(path.join(bin, BINARY), unrunnable)
    const error = await run(Effect.flip(open()), pinnedText(unrunnable))
    expect(error).toMatchObject({ _tag: "PluginSpawnFailed", plugin: "stub" })
    expect(error.message).toContain("ENOENT")
    expect(readdirSync(runDir)).toEqual([])
  })
})

describe("the binary that runs", () => {
  const SAYS_WHERE = [
    "#!/bin/sh",
    `printf '%s' "$0" > "$RAN_FROM"`,
    "read -r request",
    SHELL_CONFIGURED,
    "while read -r request; do :; done",
    "",
  ].join("\n")

  it("is a copy in a folder of its own in runDir, which only this user can open, removed when the session ends", async () => {
    writeFileSync(path.join(bin, BINARY), SAYS_WHERE)
    const ranFrom = path.join(bin, "ran-from")
    const runFolders = new Set<string>()
    const seen = await run(
      Effect.flatMap(open({ RAN_FROM: ranFrom }), () =>
        Effect.sync(() => {
          const copy = readFileSync(ranFrom, "utf8")
          return {
            copy,
            text: readFileSync(copy, "utf8"),
            folderMode: statSync(path.dirname(copy)).mode & 0o777,
            copyMode: statSync(copy).mode & 0o777,
            listed: [...runFolders],
          }
        }),
      ),
      pinnedText(SAYS_WHERE),
      runFolders,
    )
    expect(path.dirname(path.dirname(seen.copy))).toBe(runDir)
    expect(path.basename(seen.copy)).toBe(BINARY)
    expect(seen.text).toBe(SAYS_WHERE)
    expect(seen.folderMode).toBe(0o700)
    expect(seen.copyMode).toBe(0o700)
    expect(seen.listed).toEqual([path.dirname(seen.copy)])
    expect([...runFolders]).toEqual([])
    expect(readdirSync(runDir)).toEqual([])
  })

  it("makes runDir, which only this user can open, when it is not there", async () => {
    rmSync(runDir, { recursive: true })
    const configured = await run(Effect.map(open(), (session) => session.configured))
    expect(configured.received).toMatchObject({ caller: "runbooks/test" })
    expect(statSync(runDir).mode & 0o777).toBe(0o700)
    expect(readdirSync(runDir)).toEqual([])
  })

  // Linux refuses to run a file open for writing (ETXTBSY), macOS does not: no callback runs while it is open.
  it("is never seen half-written by what else runs in the process, as a callback of its event loop", async () => {
    const padding = `#${"x".repeat(1_022)}\n`
    const text = `#!/bin/sh\nread -r request\n${SHELL_CONFIGURED}\nwhile read -r request; do :; done\n${padding.repeat(32_768)}`
    writeFileSync(path.join(bin, BINARY), text, { mode: 0o755 })
    const whole = Buffer.byteLength(text)
    const seen = new Set<number>()
    let looking = true
    const look = () => {
      try {
        for (const folder of readdirSync(runDir))
          for (const file of readdirSync(path.join(runDir, folder)))
            seen.add(statSync(path.join(runDir, folder, file)).size)
      } catch {}
      if (looking) setImmediate(look)
    }
    setImmediate(look)
    await run(
      Effect.map(open(), (session) => session.configured),
      pinnedText(text),
    )
    looking = false
    expect([...seen]).toEqual([whole])
  })

  const PINNED_SCRIPT = [
    "#!/bin/sh",
    "read -r request",
    SHELL_CONFIGURED,
    "while read -r request; do :; done",
    "",
  ].join("\n")
  const OTHER_SCRIPT = '#!/bin/sh\necho ran >> "$RACE_MARKER"\n'
  const SWAPPER = `
    const { linkSync, renameSync, writeSync } = require("node:fs")
    const { PINNED, OTHER, SPARE, TARGET } = process.env
    const swap = (from) => { linkSync(from, SPARE); renameSync(SPARE, TARGET) }
    swap(OTHER)
    writeSync(1, "swapping\\n")
    for (;;) for (const from of [PINNED, OTHER]) swap(from)
  `
  const OPENS = 20

  it("is the one whose hash was checked, while another process swaps binDir's file", async () => {
    const script = (name: string, text: string) => {
      const file = path.join(bin, name)
      writeFileSync(file, text, { mode: 0o755 })
      return file
    }
    const target = path.join(bin, BINARY)
    const pinnedScript = script("pinned.sh", PINNED_SCRIPT)
    const otherScript = script("other.sh", OTHER_SCRIPT)
    copyFileSync(pinnedScript, target)
    const marker = path.join(bin, "ran-other")
    const plugins = pinnedText(PINNED_SCRIPT)
    const swapper = Bun.spawn([process.execPath, "--no-env-file", "-e", SWAPPER], {
      cwd: bin,
      env: {
        HOME: bin,
        PINNED: pinnedScript,
        OTHER: otherScript,
        SPARE: path.join(bin, "spare"),
        TARGET: target,
      },
      stdio: ["ignore", "pipe", "inherit"],
    })
    const outcomes: Record<string, number> = {}
    try {
      // The opens start once the swaps have: on Linux 20 opens can take less time than Bun takes to start.
      await swapper.stdout.getReader().read()
      // A swapper that gets no processor time leaves one file in place, for any number of opens.
      const giveUp = Date.now() + 20_000
      const oneUnmet = () => !outcomes.opened || !outcomes.PluginHashMismatch
      for (let i = 0; i < OPENS || (oneUnmet() && Date.now() < giveUp); i++) {
        const outcome = await run(
          Effect.match(open({ RACE_MARKER: marker }), {
            onSuccess: () => "opened",
            onFailure: (error) => error._tag,
          }),
          plugins,
        )
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
      }
    } finally {
      swapper.kill("SIGKILL")
      await swapper.exited
    }
    const ranOther = existsSync(marker)
      ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length
      : 0
    expect({ ranOther, outcomes }).toEqual({ ranOther: 0, outcomes: expect.any(Object) })
    const met = JSON.stringify(outcomes)
    expect(outcomes.opened ?? 0, met).toBeGreaterThan(0)
    expect(outcomes.PluginHashMismatch ?? 0, met).toBeGreaterThan(0)
  })
})

describe("the protocol version", () => {
  const refused = (extra: Record<string, string>) =>
    run(
      Effect.gen(function* () {
        const error = yield* Effect.flip(open(extra))
        return { error, stopped: yield* Effect.promise(() => gone(stubPid())) }
      }),
    )

  it("refuses a plugin whose configure answer names another version, and stops it", async () => {
    const { error, stopped } = await refused({ STUB_ANSWERS: "2" })
    expect(error).toEqual(
      expect.objectContaining({
        _tag: "PluginUnsupportedProtocolVersion",
        offered: "2",
        supported: "1",
      }),
    )
    expect(stopped).toBe(true)
  })

  it("refuses a plugin that refuses this app's version, naming none of its own", async () => {
    const { error, stopped } = await refused({ STUB_SPEAKS: "2" })
    expect(error).toMatchObject({ _tag: "PluginUnsupportedProtocolVersion", supported: "1" })
    expect("offered" in error).toBe(false)
    expect(stopped).toBe(true)
  })
})

describe("timeouts", () => {
  it("fail a call that outlives its timeout, and end the session", async () => {
    const begun = Date.now()
    const [timedOut, after, took, stopped] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const first = yield* Effect.flip(session.call(hang, {}))
        const failedAfter = Date.now() - begun
        const stubStopped = yield* Effect.promise(() => gone(stubPid()))
        const next = yield* Effect.flip(session.call(echo, { word: "late" }))
        return [first, next, failedAfter, stubStopped] as const
      }),
    )
    expect(timedOut).toMatchObject({ _tag: "PluginTimedOut", method: "hang", afterMillis: 300 })
    expect(after).toBe(timedOut)
    expect(took).toBeGreaterThanOrEqual(300)
    expect(took).toBeLessThan(LIMITS.exitGraceMillis)
    expect(stopped).toBe(true)
  })

  it("stop a plugin that keeps running after standard input closes, without waiting for the scope", async () => {
    let plugin = 0
    const { kills, stopped } = await run(
      onNotingClock(({ clock, waitBegins }) =>
        Effect.gen(function* () {
          const noted = yield* notedKills(clock)
          const session = yield* open({ STUB_IGNORES_STDIN: "1" })
          plugin = stubPid()
          const call = yield* Effect.forkChild(Effect.flip(session.call(hang, {})))
          yield* waitBegins(300)
          yield* clock.adjust(300)
          yield* Fiber.join(call)
          yield* waitBegins(LIMITS.exitGraceMillis)
          yield* clock.adjust(LIMITS.exitGraceMillis)
          return { kills: noted, stopped: yield* Effect.promise(() => gone(plugin)) }
        }),
      ),
    )
    expect(kills).toEqual([{ pid: -plugin, at: 300 + LIMITS.exitGraceMillis }])
    expect(stopped).toBe(true)
  })

  it("apply to configure", async () => {
    const error = await run(Effect.flip(open({ STUB_CONFIGURE: "hang" }, stubProtocol(300))))
    expect(error).toMatchObject({ _tag: "PluginTimedOut", method: "configure", afterMillis: 300 })
  })
})

describe("lines", () => {
  it("take a line of exactly maxLineBytes", async () => {
    const answer = await run(
      Effect.flatMap(open(), (session) => session.call(line, { bytes: LIMITS.maxLineBytes })),
    )
    expect(answer.pad.length).toBeGreaterThan(LIMITS.maxLineBytes - 100)
  })

  it("refuse one a byte longer, and end the session", async () => {
    const [tooLarge, after] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const first = yield* Effect.flip(session.call(line, { bytes: LIMITS.maxLineBytes + 1 }))
        return [first, yield* Effect.flip(session.call(echo, { word: "after" }))] as const
      }),
    )
    expect(tooLarge).toMatchObject({
      _tag: "PluginTooLarge",
      limit: "line",
      max: LIMITS.maxLineBytes,
    })
    expect(after).toBe(tooLarge)
  })

  it("refuse to write a request past maxLineBytes, and the session goes on", async () => {
    const [tooLarge, after] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const word = "w".repeat(LIMITS.maxLineBytes)
        const first = yield* Effect.flip(session.call(echo, { word }))
        return [first, yield* session.call(echo, { word: "small" })] as const
      }),
    )
    expect(tooLarge).toMatchObject({
      _tag: "PluginTooLarge",
      limit: "line",
      max: LIMITS.maxLineBytes,
    })
    expect(after).toEqual({ word: "small" })
  })
})

describe("an exit", () => {
  it("fails the open call, and every later one, with the code and standard error", async () => {
    const [opened, exited, closed, after] = await run(
      onNotingClock(() =>
        Effect.gen(function* () {
          const session = yield* open()
          const isOpen = yield* session.isOpen
          const first = yield* Effect.flip(session.call(exit, { code: 3, stderr: "dying\n" }))
          return [
            isOpen,
            first,
            yield* session.isOpen,
            yield* Effect.flip(session.call(echo, { word: "after" })),
          ] as const
        }),
      ),
    )
    expect([opened, closed]).toEqual([true, false])
    expect(exited).toEqual(
      expect.objectContaining({ _tag: "PluginExited", plugin: "stub", code: 3, stderr: "dying\n" }),
    )
    expect(after).toBe(exited)
    expect(exited).not.toHaveProperty("stderrCut")
  })

  const EXITS_IDLE = [
    "#!/bin/sh",
    'echo $$ > "$STUB_STARTED"',
    "read -r request",
    SHELL_CONFIGURED,
    "sleep 90 &",
    'echo $! > "$STUB_STARTED.child"',
    "exit 0",
    "",
  ].join("\n")

  it("with no call open leaves the session not open, though its child holds standard output", async () => {
    writeFileSync(path.join(bin, BINARY), EXITS_IDLE)
    let grandchild = 0
    try {
      const isOpen = await run(
        Effect.gen(function* () {
          const session = yield* open()
          const stub = stubPid()
          yield* Effect.promise(() => gone(stub))
          grandchild = Number(readFileSync(`${started}.child`, "utf8"))
          return yield* session.isOpen
        }),
        pinnedText(EXITS_IDLE),
      )
      expect(isOpen).toBe(false)
      expect(await gone(grandchild)).toBe(true)
    } finally {
      if (grandchild > 0 && alive(grandchild)) process.kill(grandchild, "SIGKILL")
    }
  })

  it("keeps only the last maxStderrBytes of standard error", async () => {
    const exited = await run(
      Effect.flatMap(open(), (session) =>
        Effect.flip(session.call(flood, { bytes: 4 * LIMITS.maxStderrBytes, tail: "THE END" })),
      ),
    )
    expect(exited).toMatchObject({ _tag: "PluginExited", code: 1 })
    const stderr = "stderr" in exited ? exited.stderr : ""
    expect(Buffer.byteLength(stderr)).toBe(LIMITS.maxStderrBytes)
    expect(stderr.endsWith("eeeTHE END")).toBe(true)
    expect(exited).toHaveProperty("stderrCut", true)
  })
})

describe("standard output closing", () => {
  const CLOSES_STDOUT = [
    "#!/bin/sh",
    'echo $$ > "$STUB_STARTED"',
    "read -r request",
    SHELL_CONFIGURED,
    "read -r request",
    "exec 1>&-",
    "while read -r request; do :; done",
    "",
  ].join("\n")

  it("while the plugin keeps running ends the session after the grace period, and stops it", async () => {
    writeFileSync(path.join(bin, BINARY), CLOSES_STDOUT)
    const seen = await run(
      onNotingClock(({ clock, waitBegins }) =>
        Effect.gen(function* () {
          const session = yield* open()
          const call = yield* Effect.forkChild(
            Effect.flip(session.call(echo, { word: "never answered" })),
          )
          yield* waitBegins(LIMITS.exitGraceMillis)
          yield* clock.adjust(LIMITS.exitGraceMillis - 1)
          const endedBefore = call.pollUnsafe() !== undefined
          yield* clock.adjust(1)
          const first = yield* Fiber.join(call)
          const stopped = yield* Effect.promise(() => gone(stubPid()))
          const after = yield* Effect.flip(session.call(echo, { word: "after" }))
          return { endedBefore, first, stopped, after }
        }),
      ),
      pinnedText(CLOSES_STDOUT),
    )
    expect(seen.endedBefore).toBe(false)
    expect(seen.first).toMatchObject({ _tag: "PluginProtocolViolation", plugin: "stub" })
    expect(seen.first.message).toContain("closed its standard output")
    expect(seen.stopped).toBe(true)
    expect(seen.after).toBe(seen.first)
  })

  const CLOSES_STDOUT_IGNORES_STDIN = [
    "#!/bin/sh",
    'echo $$ > "$STUB_STARTED"',
    "read -r request",
    SHELL_CONFIGURED,
    "read -r request",
    "exec 1>&-",
    "exec sleep 60",
    "",
  ].join("\n")

  it("while the plugin ignores standard input closing too, kills its group a grace period after the session ends", async () => {
    writeFileSync(path.join(bin, BINARY), CLOSES_STDOUT_IGNORES_STDIN)
    let plugin = 0
    try {
      const seen = await run(
        onNotingClock(({ clock, waitBegins }) =>
          Effect.gen(function* () {
            const kills = yield* notedKills(clock)
            const session = yield* open()
            plugin = stubPid()
            const call = yield* Effect.forkChild(
              Effect.flip(session.call(echo, { word: "never answered" })),
            )
            yield* waitBegins(LIMITS.exitGraceMillis)
            yield* clock.adjust(LIMITS.exitGraceMillis)
            const ended = yield* Fiber.join(call)
            yield* waitBegins(LIMITS.exitGraceMillis)
            const killsBefore = [...kills]
            const aliveBefore = alive(plugin)
            yield* clock.adjust(LIMITS.exitGraceMillis)
            const stopped = yield* Effect.promise(() => gone(plugin))
            return { ended, killsBefore, aliveBefore, kills, stopped }
          }),
        ),
        pinnedText(CLOSES_STDOUT_IGNORES_STDIN),
      )
      expect(seen.ended).toMatchObject({ _tag: "PluginProtocolViolation", plugin: "stub" })
      expect(seen.ended.message).toContain("closed its standard output")
      expect(seen.killsBefore).toEqual([])
      expect(seen.aliveBefore).toBe(true)
      expect(seen.kills).toEqual([{ pid: -plugin, at: 2 * LIMITS.exitGraceMillis }])
      expect(seen.stopped).toBe(true)
    } finally {
      if (plugin > 0 && alive(plugin)) process.kill(plugin, "SIGKILL")
    }
  })
})

describe("protocol violations", () => {
  const violation = (name: (typeof VIOLATIONS)[number], word = "") =>
    run(
      Effect.gen(function* () {
        const session = yield* open()
        const first = yield* Effect.flip(session.call(violating(name), {}))
        const after = yield* Effect.flip(session.call(echo, { word }))
        return { first, after }
      }),
    )

  it.each([
    ["unknownId", "a response names a request that is not open"],
    ["notJson", "a line on standard output is not JSON"],
    ["idAndMethod", "the plugin sent a request: a message with an id and a method"],
    ["nullId", "the plugin could not read a request"],
    ["notifyUnknown", "a notification names a request that is not open"],
    ["notifyCall", "a notification names a call that streams nothing"],
  ] as const)("end the session, quoting nothing the plugin sent: %s", async (name, message) => {
    const { first, after } = await violation(name)
    expect(first).toMatchObject({ _tag: "PluginProtocolViolation", plugin: "stub", message })
    expect(JSON.stringify(first)).not.toContain(PLUGIN_TEXT)
    expect(after).toBe(first)
  })

  it("end the session at a notification its call does not stream, quoting nothing the plugin sent", async () => {
    const error = await run(
      Effect.flatMap(open(), (session) =>
        Effect.flip(Stream.runDrain(session.stream(notifyWrong, {}))),
      ),
    )
    expect(error).toMatchObject({
      _tag: "PluginProtocolViolation",
      plugin: "stub",
      message: "a notification is not one notifyWrong streams",
    })
    expect(JSON.stringify(error)).not.toContain(PLUGIN_TEXT)
  })

  it("include a result that does not match its schema, which the message does not quote", async () => {
    const wrong = method(
      "echo",
      Schema.Struct({ word: Schema.String }),
      Schema.Struct({ word: Schema.Int }),
    )
    const error = await run(
      Effect.flatMap(open(), (session) => Effect.flip(session.call(wrong, { word: "s3cr3t" }))),
    )
    expect(error).toMatchObject({
      _tag: "PluginProtocolViolation",
      message: "the result of echo does not match its schema",
    })
    expect(JSON.stringify(error)).not.toContain("s3cr3t")
  })
})

describe("a remote error", () => {
  it("is parsed into the kind's error kinds, unknown for one it does not know, and the session goes on", async () => {
    const [known, unknown, after] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        return [
          yield* Effect.flip(session.call(remoteError, { kind: "stubbed", detail: "d" })),
          yield* Effect.flip(session.call(remoteError, { kind: "newKind", detail: "e" })),
          yield* session.call(echo, { word: "still here" }),
        ] as const
      }),
    )
    expect(known).toEqual({
      _tag: "PluginRemoteError",
      plugin: "stub",
      method: "remoteError",
      kind: "stubbed",
      rawKind: "stubbed",
      message: "the stub refused",
      data: { detail: "d" },
    })
    expect(unknown).toMatchObject({ kind: "unknown", rawKind: "newKind", data: { detail: "e" } })
    expect(after).toEqual({ word: "still here" })
  })

  it("of kind timedOut, answered before the method's limit, ends only that call", async () => {
    const begun = Date.now()
    const [timedOut, took, after] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const refused = yield* Effect.flip(session.call(budget, {}))
        const at = Date.now() - begun
        return [refused, at, yield* session.call(echo, { word: "still here" })] as const
      }),
    )
    expect(timedOut).toMatchObject({
      _tag: "PluginRemoteError",
      method: "budget",
      kind: "timedOut",
    })
    expect(took).toBeLessThan(1_500)
    expect(after).toEqual({ word: "still here" })
  })
})

describe("a stream", () => {
  it("gets its request's notifications in order, then its result", async () => {
    const items = await run(
      Effect.flatMap(open(), (session) => Stream.runCollect(session.stream(count, { n: 3 }))),
    )
    expect(items).toEqual([
      { _tag: "Notification", params: { i: 1 } },
      { _tag: "Notification", params: { i: 2 } },
      { _tag: "Notification", params: { i: 3 } },
      { _tag: "Result", result: { n: 3 } },
    ])
  })

  it("takes maxStreamItems notifications, and refuses one more", async () => {
    const [items, tooLarge] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const all = yield* Stream.runCount(session.stream(count, { n: LIMITS.maxStreamItems }))
        const over = yield* Effect.flip(
          Stream.runDrain(session.stream(count, { n: LIMITS.maxStreamItems + 1 })),
        )
        return [all, over] as const
      }),
    )
    expect(items).toBe(LIMITS.maxStreamItems + 1)
    expect(tooLarge).toMatchObject({
      _tag: "PluginTooLarge",
      limit: "streamItems",
      max: LIMITS.maxStreamItems,
    })
  })

  it("whose reader stalls leaves another call on the session answered", async () => {
    const answered = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const stalled = yield* Deferred.make<void>()
        yield* Effect.forkScoped(
          Stream.runForEach(session.stream(count, { n: 100 }), () =>
            Effect.andThen(Deferred.succeed(stalled, undefined), Effect.never),
          ),
        )
        yield* Deferred.await(stalled)
        return yield* session.call(echo, { word: "meanwhile" }).pipe(Effect.timeoutOption(3_000))
      }),
    )
    expect(answered).toEqual(Option.some({ word: "meanwhile" }))
  })

  type Tick = StreamItem<{ readonly i: number }, { readonly n: number }>
  const ticks = (n: number): Array<Tick> => [
    ...Array.from({ length: n }, (_, i): Tick => ({ _tag: "Notification", params: { i: i + 1 } })),
    { _tag: "Result", result: { n } },
  ]

  const SMALL = 1_000
  const linesOf = (total: number): Array<number> => {
    const sizes: Array<number> = []
    for (let left = total - SMALL; left > 0; left -= LIMITS.maxLineBytes)
      sizes.push(Math.min(left, LIMITS.maxLineBytes))
    return [...sizes, SMALL]
  }
  const paced = <A, E>(stream: Stream.Stream<A, E>) =>
    Effect.gen(function* () {
      const taken = yield* Queue.unbounded<A>()
      const allowed = yield* Queue.unbounded<void>()
      yield* Effect.forkScoped(
        Stream.runForEach(stream, (item) =>
          Effect.andThen(Queue.offer(taken, item), Queue.take(allowed)),
        ),
      )
      return {
        first: Queue.take(taken),
        next: (n: number) =>
          Effect.andThen(
            Queue.offerAll(
              allowed,
              Array.from({ length: n }, () => undefined),
            ),
            Effect.forEach(Array.from({ length: n }), () => Queue.take(taken)),
          ),
      }
    })
  const holding = (held: ReadonlyArray<number>, char?: string) =>
    Effect.gen(function* () {
      const session = yield* open()
      const reader = yield* paced(
        session.stream(sized, { groups: [[SMALL], held], ...(char === undefined ? {} : { char }) }),
      )
      yield* reader.first
      const ended = yield* session
        .call(release, {})
        .pipe(Effect.match({ onFailure: Option.some, onSuccess: () => Option.none() }))
      return { ended, stillOpen: yield* session.isOpen, reader }
    })

  it("holds exactly maxStreamBytes its reader has not taken, and gives it all in order", async () => {
    const held = linesOf(LIMITS.maxStreamBytes)
    const { ended, stillOpen, items } = await run(
      Effect.gen(function* () {
        const { reader, ...at } = yield* holding(held)
        return { ...at, items: yield* reader.next(held.length + 1) }
      }),
    )
    expect(ended).toEqual(Option.none())
    expect(stillOpen).toBe(true)
    expect(items).toEqual(ticks(held.length + 1).slice(1))
  })

  it("holding one byte past maxStreamBytes its reader has not taken ends the session with PluginTooLarge", async () => {
    const { ended, stillOpen } = await run(holding(linesOf(LIMITS.maxStreamBytes + 1)))
    expect(ended).toEqual(
      Option.some(
        expect.objectContaining({
          _tag: "PluginTooLarge",
          limit: "streamBytes",
          max: LIMITS.maxStreamBytes,
        }),
      ),
    )
    expect(stillOpen).toBe(false)
  })

  // A JavaScript string counts a three-byte character as one and a four-byte one as two.
  for (const [width, char] of [
    ["three", "\u20ac"],
    ["four", "\u{1F600}"],
  ] as const)
    it(`counts a line of ${width}-byte characters by its bytes`, async () => {
      const [atCap, past] = await run(
        Effect.all([
          holding(linesOf(LIMITS.maxStreamBytes), char),
          holding(linesOf(LIMITS.maxStreamBytes + 1), char),
        ]),
      )
      expect(atCap.ended).toEqual(Option.none())
      expect(atCap.stillOpen).toBe(true)
      expect(past.ended).toEqual(
        Option.some(expect.objectContaining({ _tag: "PluginTooLarge", limit: "streamBytes" })),
      )
      expect(past.stillOpen).toBe(false)
    })

  it("counts only what its reader has not taken: once it took all it held, it holds maxStreamBytes again", async () => {
    const held = linesOf(LIMITS.maxStreamBytes)
    const { stillOpen, items } = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const reader = yield* paced(session.stream(sized, { groups: [[SMALL], held, held] }))
        const first = yield* reader.first
        yield* session.call(release, {})
        const before = yield* reader.next(held.length)
        yield* session.call(release, {})
        const heldAgain = yield* session.isOpen
        const after = yield* reader.next(held.length + 1)
        return { stillOpen: heldAgain, items: [first, ...before, ...after] }
      }),
    )
    expect(stillOpen).toBe(true)
    expect(items).toEqual(ticks(2 * held.length + 1))
  })

  it("closed before its result cancels the call: standard input closes and the plugin exits", async () => {
    const [first, after] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const taken = yield* Stream.runCollect(Stream.take(session.stream(count, { n: 1_000 }), 1))
        return [taken, yield* Effect.flip(session.call(echo, { word: "after" }))] as const
      }),
    )
    expect(first).toEqual([{ _tag: "Notification", params: { i: 1 } }])
    expect(after).toMatchObject({ _tag: "PluginExited", code: 0 })
  })
})

describe("giving up a call", () => {
  it("cancels it: standard input closes, and the calls left fail once the plugin exits", async () => {
    const [gaveUp, after] = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const first = yield* Effect.timeoutOption(
          session.call(later, { word: "never", millis: 10_000 }),
          100,
        )
        expect(yield* session.isOpen).toBe(false)
        return [first, yield* Effect.flip(session.call(echo, { word: "after" }))] as const
      }),
    )
    expect(gaveUp).toEqual(Option.none())
    expect(after).toMatchObject({ _tag: "PluginExited", code: 0 })
  })
})

describe("closing the session", () => {
  it("closes standard input, and the plugin and what it started stop", async () => {
    let grandchild = 0
    const begun = Date.now()
    try {
      await run(
        Effect.flatMap(open(), (session) =>
          Effect.map(session.call(child, {}), ({ pid }) => {
            grandchild = pid
          }),
        ),
      )
      expect(Date.now() - begun).toBeLessThan(LIMITS.exitGraceMillis)
      expect(alive(stubPid())).toBe(false)
      expect(await gone(grandchild)).toBe(true)
    } finally {
      if (grandchild > 0 && alive(grandchild)) process.kill(grandchild, "SIGKILL")
    }
  })

  it("kills a plugin that keeps running after standard input closes, after the grace period", async () => {
    let grandchild = 0
    try {
      const { closedBefore, kills } = await run(
        onNotingClock(({ clock, waitBegins }) =>
          Effect.gen(function* () {
            const noted = yield* notedKills(clock)
            const closing = yield* Effect.forkChild(
              Effect.scoped(
                Effect.gen(function* () {
                  const session = yield* open({ STUB_IGNORES_STDIN: "1" })
                  grandchild = (yield* session.call(child, {})).pid
                }),
              ),
            )
            yield* waitBegins(LIMITS.exitGraceMillis)
            yield* clock.adjust(LIMITS.exitGraceMillis - 1)
            const early = closing.pollUnsafe() !== undefined
            yield* clock.adjust(1)
            yield* Fiber.join(closing)
            return { closedBefore: early, kills: noted }
          }),
        ),
      )
      expect(closedBefore).toBe(false)
      expect(kills).toEqual([{ pid: -stubPid(), at: LIMITS.exitGraceMillis }])
      expect(alive(stubPid())).toBe(false)
      expect(await gone(grandchild)).toBe(true)
    } finally {
      for (const pid of [grandchild, existsSync(started) ? stubPid() : 0]) {
        if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL")
      }
    }
  })
})

const spawned: PluginSubject = {
  using: (plugin, use) =>
    run(
      Effect.exit(
        Effect.gen(function* () {
          const owner = yield* PluginProcess
          const session = yield* owner.open(
            CONTRACT_PROTOCOL,
            "stub",
            given({
              ...(plugin.speaks === undefined ? {} : { STUB_SPEAKS: plugin.speaks }),
              ...(plugin.answers === undefined ? {} : { STUB_ANSWERS: plugin.answers }),
            }),
            (fields) => fields,
          )
          return yield* use(session)
        }),
      ),
    ),
}

pluginProcessContract("nodePluginProcess", () => spawned)
