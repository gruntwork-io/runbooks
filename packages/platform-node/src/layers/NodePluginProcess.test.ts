/**
 * The transport owner against a real plugin process: `../fixtures/pluginStub.ts`,
 * copied into a temporary bin folder as `runbooks-credential-stub` and
 * pinned by its SHA-256, so every test goes through the hash check, the
 * spawn and the pipes. Each method of the stub scripts one behaviour.
 */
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
  Clock,
  Duration,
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
import { TestClock } from "effect/testing"
import {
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
import { binaryName, nodePluginProcess } from "./NodePluginProcess.ts"

const STUB = path.join(import.meta.dirname, "..", "fixtures", "pluginStub.ts")
/**
 * The stub's SHA-256, pinned as `plugins.lock` pins a released binary. After
 * changing the stub, pin it again with the output of
 * `shasum -a 256 packages/platform-node/src/fixtures/pluginStub.ts`.
 */
const STUB_SHA256 = Schema.decodeUnknownSync(Sha256)(
  "9b4e9d6329e3ed1817529fec615f80a4dafbdfa459c85048ae543cb114b92ea3",
)

const PLATFORM = Schema.decodeUnknownSync(Platform)(
  `${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
)
const BINARY = binaryName("credential", "stub", PLATFORM)
/** What the owner is told the person can do about a binary that is missing or not the pinned one. */
const WHEN_MISSING = "Install the stub again."
/** Bun for the stub's `#!`, and `/bin` for its `sleep`: the only environment a test gives it. */
const PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`

/** Bun's per-test timeout for a test that waits out `LIMITS.exitGraceMillis`. */
const WAITS_OUT_GRACE = LIMITS.exitGraceMillis + 5_000

const pinned = (sha256: Partial<Record<Platform, Sha256>>): PluginEntry => ({
  name: "stub",
  kind: "credential",
  version: "0.0.0",
  sha256,
})

/** The plugins `run` takes, with a binary of exactly `text` pinned as the stub. */
const pinnedText = (text: string) => [
  pinned({
    [PLATFORM]: Schema.decodeUnknownSync(Sha256)(
      new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    ),
  }),
]

/**
 * A shell plugin's answer to configure, the first request. A shell plugin
 * starts faster than the stub, and can close its own standard output,
 * which Bun cannot.
 */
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
/** Answers `timedOut` a second before the limit `configure` gave it. */
const budget = method("budget", Empty, Empty, 1_500)
const count: StreamMethod<{ readonly n: number }, { readonly i: number }, { readonly n: number }> =
  {
    ...method("count", Schema.Struct({ n: Schema.Int }), Schema.Struct({ n: Schema.Int })),
    notification: { method: "count.tick", params: Schema.Struct({ i: Schema.Int }) },
  }

/**
 * Ticks whose lines are exactly the sizes in `groups`, in bytes without the
 * newline, each padded with `char`: the first group at once, and each next
 * one when `release` asks (pluginStub.ts).
 */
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
/** Has the `sized` stream that waits send its next group, and answers after it. */
const release = method("release", Empty, Empty)

/** Methods whose answer breaks the protocol, by name (`protocol violations`). */
const VIOLATIONS = [
  "unknownId",
  "notJson",
  "idAndMethod",
  "nullId",
  "notifyUnknown",
  "notifyCall",
] as const
const violating = (name: (typeof VIOLATIONS)[number]) => method(name, Empty, Empty)
/** A call that streams count.tick, answered with a notification of another name. */
const notifyWrong: StreamMethod<typeof Empty.Type, { readonly i: number }, { readonly n: number }> =
  {
    ...method("notifyWrong", Empty, Schema.Struct({ n: Schema.Int })),
    notification: { method: "count.tick", params: Schema.Struct({ i: Schema.Int }) },
  }
/** The text the stub puts in each message that breaks the protocol (pluginStub.ts). */
const PLUGIN_TEXT = "plugin-text-4242"

const stubProtocol = (
  configureTimeoutMillis?: number,
): PluginProtocol<
  "invalidParams" | "stubbed" | "timedOut",
  { readonly stateDir: string },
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

/** The stub's environment: `extra`, and a HOME of its own so Bun never reads or writes the real one. */
const environment = (extra: Record<string, string> = {}) => ({
  PATH,
  HOME: bin,
  STUB_STARTED: started,
  ...extra,
})

const given = (extra?: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(environment(extra)).map(([name, value]) => [name, Redacted.make(value)]),
  )

/** Runs `effect` in a scope over the owner, pinned to the stub. */
const run = <A, E>(
  effect: Effect.Effect<A, E, PluginProcess | Scope.Scope>,
  plugins: ReadonlyArray<PluginEntry> = [pinned({ [PLATFORM]: STUB_SHA256 })],
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(
        nodePluginProcess({
          binDir: bin,
          runDir,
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

/** Waits up to `millis` for `pid` to be gone: an orphan is reaped by init, not by this process. */
const gone = async (pid: number, millis = 2_000) => {
  const until = Date.now() + millis
  while (alive(pid) && Date.now() < until) await Bun.sleep(20)
  return !alive(pid)
}

/** The stub's process id, from the file it writes when it starts. */
const stubPid = () => Number(readFileSync(started, "utf8"))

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
    const actual = new Bun.CryptoHasher("sha256")
      .update(readFileSync(path.join(bin, BINARY)))
      .digest("hex")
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
  /** Writes the path it runs from to `RAN_FROM`, answers configure, then waits for standard input to close. */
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
    const seen = await run(
      Effect.flatMap(open({ RAN_FROM: ranFrom }), () =>
        Effect.sync(() => {
          const copy = readFileSync(ranFrom, "utf8")
          return {
            copy,
            text: readFileSync(copy, "utf8"),
            folderMode: statSync(path.dirname(copy)).mode & 0o777,
            copyMode: statSync(copy).mode & 0o777,
          }
        }),
      ),
      pinnedText(SAYS_WHERE),
    )
    expect(path.dirname(path.dirname(seen.copy))).toBe(runDir)
    expect(path.basename(seen.copy)).toBe(BINARY)
    expect(seen.text).toBe(SAYS_WHERE)
    expect(seen.folderMode).toBe(0o700)
    expect(seen.copyMode).toBe(0o700)
    expect(readdirSync(runDir)).toEqual([])
  })

  it("makes runDir, which only this user can open, when it is not there", async () => {
    rmSync(runDir, { recursive: true })
    const configured = await run(Effect.map(open(), (session) => session.configured))
    expect(configured.received).toMatchObject({ caller: "runbooks/test" })
    expect(statSync(runDir).mode & 0o777).toBe(0o700)
    expect(readdirSync(runDir)).toEqual([])
  })

  // Linux refuses to run a file while any process holds it open for writing, with ETXTBSY. A child
  // forked while the copy is open holds its descriptor until that child runs its own program: a
  // script another block starts, or another plugin's start, in the same process. A run on
  // Linux CI failed `posix_spawn '/tmp/plugin-lXbDIQ/runbooks-credential-aws'` with it. macOS
  // refuses nothing, so this holds what causes it: while the copy is open for writing, no
  // callback of the process runs, so nothing can fork then. Whatever else runs, between the
  // events of the loop, finds the copy absent or whole.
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
      } catch {
        // The session's end removed the folder between the listing and the stat: no copy is left to see.
      }
      if (looking) setImmediate(look)
    }
    setImmediate(look)
    await run(
      Effect.map(open(), (session) => session.configured),
      pinnedText(text),
    )
    looking = false
    // A copy that fills in over many turns is seen at many sizes; one made at once at only its own.
    expect([...seen].filter((size) => size !== whole)).toEqual([])
  })

  /** Answers configure, then waits for standard input to close. */
  const PINNED_SCRIPT = [
    "#!/bin/sh",
    "read -r request",
    SHELL_CONFIGURED,
    "while read -r request; do :; done",
    "",
  ].join("\n")
  /** The program swapped in: a line in `RACE_MARKER` each time it runs. */
  const OTHER_SCRIPT = '#!/bin/sh\necho ran >> "$RACE_MARKER"\n'
  /**
   * Renames each script in turn over the binary, each an atomic replace,
   * until it is killed. It writes a line once it has swapped in the other
   * script, written at once: the loop never lets an asynchronous write out.
   */
  const SWAPPER = `
    const { linkSync, renameSync, writeSync } = require("node:fs")
    const { PINNED, OTHER, SPARE, TARGET } = process.env
    const swap = (from) => { linkSync(from, SPARE); renameSync(SPARE, TARGET) }
    swap(OTHER)
    writeSync(1, "swapping\\n")
    for (;;) for (const from of [PINNED, OTHER]) swap(from)
  `
  const OPENS = 20
  /**
   * Bun's timeout for the race. On macOS an open takes about 100 ms, not
   * 5: Gatekeeper checks each new program file before it first runs.
   */
  const RACE_TIMEOUT = 15_000

  it(
    "is the one whose hash was checked, while another process swaps binDir's file",
    async () => {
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
        for (let i = 0; i < OPENS; i++) {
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
      expect(outcomes.opened ?? 0).toBeGreaterThan(0)
      // The swaps reached the opens: some hash checks read the other script.
      expect(outcomes.PluginHashMismatch ?? 0).toBeGreaterThan(0)
    },
    RACE_TIMEOUT,
  )
})

describe("the protocol version", () => {
  /** Opens with `extra`, expecting a failure, and whether the stub stopped before the scope closed. */
  const refused = (extra: Record<string, string>) =>
    run(
      Effect.gen(function* () {
        const error = yield* Effect.flip(open(extra))
        return { error, stopped: yield* Effect.promise(() => gone(stubPid(), 1_000)) }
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
        const stubStopped = yield* Effect.promise(() => gone(stubPid(), 1_000))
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

  it(
    "stop a plugin that keeps running after standard input closes, without waiting for the scope",
    async () => {
      const stopped = await run(
        Effect.gen(function* () {
          const session = yield* open({ STUB_IGNORES_STDIN: "1" })
          yield* Effect.flip(session.call(hang, {}))
          return yield* Effect.promise(() => gone(stubPid(), LIMITS.exitGraceMillis + 1_000))
        }),
      )
      expect(stopped).toBe(true)
    },
    WAITS_OUT_GRACE,
  )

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
    )
    expect([opened, closed]).toEqual([true, false])
    expect(exited).toEqual(
      expect.objectContaining({ _tag: "PluginExited", plugin: "stub", code: 3, stderr: "dying\n" }),
    )
    expect(after).toBe(exited)
    // All it wrote is kept, so none of it was cut.
    expect(exited).not.toHaveProperty("stderrCut")
  })

  /** Answers configure, then exits, leaving a child that holds its standard output open. */
  const EXITS_IDLE = [
    "#!/bin/sh",
    'echo $$ > "$STUB_STARTED"',
    "read -r request",
    SHELL_CONFIGURED,
    "sleep 30 &",
    'echo $! > "$STUB_STARTED.child"',
    "exit 0",
    "",
  ].join("\n")

  // The credential client
  // asks before each call, and starts another plugin when this is false.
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
  /** Answers configure, closes standard output on the next request, and runs until standard input closes. */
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

  it(
    "while the plugin keeps running ends the session after the grace period, and stops it",
    async () => {
      writeFileSync(path.join(bin, BINARY), CLOSES_STDOUT)
      const [first, took, stopped, after] = await run(
        Effect.gen(function* () {
          const session = yield* open()
          const called = Date.now()
          // Bounded here, so this fails as an assertion before the call's own 30 s timeout.
          const failed = yield* Effect.flip(session.call(echo, { word: "never answered" })).pipe(
            Effect.timeoutOption(LIMITS.exitGraceMillis + 2_000),
          )
          const failedAfter = Date.now() - called
          const stubStopped = yield* Effect.promise(() => gone(stubPid(), 1_000))
          const next = yield* Effect.flip(session.call(echo, { word: "after" }))
          return [Option.getOrUndefined(failed), failedAfter, stubStopped, next] as const
        }),
        pinnedText(CLOSES_STDOUT),
      )
      expect(first).toMatchObject({ _tag: "PluginProtocolViolation", plugin: "stub" })
      expect(first?.message).toContain("closed its standard output")
      expect(took).toBeGreaterThanOrEqual(LIMITS.exitGraceMillis - 50)
      expect(took).toBeLessThan(LIMITS.exitGraceMillis + 1_000)
      expect(stopped).toBe(true)
      expect(first).toBe(after)
    },
    WAITS_OUT_GRACE,
  )

  /** Answers configure, closes standard output on the next request, and runs until killed. */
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

  // The index row: #636's test did not pin this kill, about 10 s after standard output closes.
  it("while the plugin ignores standard input closing too, kills its group a grace period after the session ends", async () => {
    writeFileSync(path.join(bin, BINARY), CLOSES_STDOUT_IGNORES_STDIN)
    const kill = process.kill
    /** Each SIGKILL sent, with the test clock's time. */
    const kills: Array<{ readonly pid: number; readonly at: number }> = []
    let plugin = 0
    try {
      const seen = await run(
        Effect.gen(function* () {
          const clock = yield* TestClock.testClockWith(Effect.succeed)
          // Each sleep's millis, noted as it begins: the clock moves only once a wait has begun.
          const begun = yield* Queue.unbounded<number>()
          const noting: Clock.Clock = {
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            sleep: (duration) =>
              Effect.andThen(
                Queue.offer(begun, Duration.toMillis(duration)),
                clock.sleep(duration),
              ),
          }
          /** Whether a wait of `LIMITS.exitGraceMillis` begins within 2 s. */
          const graceBegins = clock.withLive(
            Effect.gen(function* () {
              let millis = 0
              while (millis !== LIMITS.exitGraceMillis) millis = yield* Queue.take(begun)
            }).pipe(Effect.timeoutOption(2_000), Effect.map(Option.isSome)),
          )
          process.kill = (pid, signal) => {
            if (signal === "SIGKILL") kills.push({ pid, at: clock.currentTimeMillisUnsafe() })
            return kill.call(process, pid, signal)
          }
          return yield* Effect.gen(function* () {
            const session = yield* open()
            plugin = stubPid()
            const call = yield* Effect.forkChild(
              Effect.flip(session.call(echo, { word: "never answered" })),
            )
            const outputGrace = yield* graceBegins
            yield* clock.adjust(LIMITS.exitGraceMillis)
            const ended = yield* Fiber.join(call)
            const stopGrace = yield* graceBegins
            const killsBefore = [...kills]
            const aliveBefore = alive(plugin)
            yield* clock.adjust(LIMITS.exitGraceMillis)
            const stopped = yield* Effect.promise(() => gone(plugin))
            return { outputGrace, ended, stopGrace, killsBefore, aliveBefore, stopped }
          }).pipe(Effect.provideService(Clock.Clock, noting))
        }).pipe(Effect.provide(TestClock.layer())),
        pinnedText(CLOSES_STDOUT_IGNORES_STDIN),
      )
      expect(seen.outputGrace).toBe(true)
      expect(seen.ended).toMatchObject({ _tag: "PluginProtocolViolation", plugin: "stub" })
      expect(seen.ended.message).toContain("closed its standard output")
      expect(seen.stopGrace).toBe(true)
      expect(seen.killsBefore).toEqual([])
      expect(seen.aliveBefore).toBe(true)
      expect(kills).toEqual([{ pid: -plugin, at: 2 * LIMITS.exitGraceMillis }])
      expect(seen.stopped).toBe(true)
    } finally {
      process.kill = kill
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

  // One reader takes the plugin's standard output for every call, so a
  // stream's reader that stops taking must not stop the others' answers.
  it("whose reader stalls leaves another call on the session answered", async () => {
    const answered = await run(
      Effect.gen(function* () {
        const session = yield* open()
        // Takes the first of 100 ticks, and no other.
        yield* Effect.forkScoped(
          Stream.runForEach(session.stream(count, { n: 100 }), () => Effect.never),
        )
        yield* Effect.sleep(500)
        return yield* session.call(echo, { word: "meanwhile" }).pipe(Effect.timeoutOption(3_000))
      }),
    )
    expect(answered).toEqual(Option.some({ word: "meanwhile" }))
  }, 20_000)

  type Tick = StreamItem<{ readonly i: number }, { readonly n: number }>
  /** The ticks 1 to `n`, then the result, as a stream gives them. */
  const ticks = (n: number): Array<Tick> => [
    ...Array.from({ length: n }, (_, i): Tick => ({ _tag: "Notification", params: { i: i + 1 } })),
    { _tag: "Result", result: { n } },
  ]

  /** A tick line whose size does not matter: the first, which the reader takes before the others come. */
  const SMALL = 1_000
  /** Sizes of tick lines that add up to `total` bytes, none longer than a line may be, the last `SMALL`. */
  const linesOf = (total: number): Array<number> => {
    const sizes: Array<number> = []
    for (let left = total - SMALL; left > 0; left -= LIMITS.maxLineBytes)
      sizes.push(Math.min(left, LIMITS.maxLineBytes))
    return [...sizes, SMALL]
  }
  /**
   * Reads `stream` in a fiber of the scope, one item at a time: it takes an
   * item, hands it over, and takes the next only once `next` allows it. So
   * the test knows what the stream holds that its reader has not taken.
   */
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
        /** The first item, which the reader takes unasked. */
        first: Queue.take(taken),
        /** The `n` items the reader takes once allowed `n` more. */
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
  /**
   * A session whose `sized` stream sends a first tick, which its reader
   * takes, then lines of the sizes in `held`, which it does not: the error
   * that ended the session, if any, whether it is open, and the reader.
   */
  const holding = (held: ReadonlyArray<number>, char?: string) =>
    Effect.gen(function* () {
      const session = yield* open()
      const reader = yield* paced(
        session.stream(sized, { groups: [[SMALL], held], ...(char === undefined ? {} : { char }) }),
      )
      yield* reader.first
      // `release` is answered after the lines it asked for, so all of them came.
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
  }, 20_000)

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
  }, 20_000)

  // A JavaScript string counts a three-byte character as one and a
  // four-byte one as two, so a count of characters would hold more.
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
    }, 20_000)

  it("counts only what its reader has not taken: once it took all it held, it holds maxStreamBytes again", async () => {
    const held = linesOf(LIMITS.maxStreamBytes)
    const { stillOpen, items } = await run(
      Effect.gen(function* () {
        const session = yield* open()
        const reader = yield* paced(session.stream(sized, { groups: [[SMALL], held, held] }))
        const first = yield* reader.first
        yield* session.call(release, {})
        const before = yield* reader.next(held.length)
        // The reader took all it held, and waits again while as much comes.
        yield* session.call(release, {})
        const heldAgain = yield* session.isOpen
        const after = yield* reader.next(held.length + 1)
        return { stillOpen: heldAgain, items: [first, ...before, ...after] }
      }),
    )
    expect(stillOpen).toBe(true)
    expect(items).toEqual(ticks(2 * held.length + 1))
  }, 20_000)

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
        // Not open from the moment standard input closes, before the plugin exits.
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

  it(
    "kills a plugin that keeps running after standard input closes, after the grace period",
    async () => {
      let grandchild = 0
      let closed = 0
      try {
        await run(
          Effect.gen(function* () {
            const session = yield* open({ STUB_IGNORES_STDIN: "1" })
            grandchild = (yield* session.call(child, {})).pid
            closed = Date.now()
          }),
        )
        const took = Date.now() - closed
        expect(took).toBeGreaterThanOrEqual(LIMITS.exitGraceMillis - 50)
        expect(took).toBeLessThan(LIMITS.exitGraceMillis + 1_000)
        expect(alive(stubPid())).toBe(false)
        expect(await gone(grandchild)).toBe(true)
      } finally {
        for (const pid of [grandchild, existsSync(started) ? stubPid() : 0]) {
          if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL")
        }
      }
    },
    WAITS_OUT_GRACE,
  )
})
