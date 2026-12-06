/**
 * The plugin transport owner: the only code that starts a plugin binary.
 * It implements `PluginProcess` (`@runbooks/core/plugin/transport`) over
 * `node:child_process`, one JSON-RPC 2.0 message per line
 * (`plugin/base.schema.json`).
 *
 * - A plugin is found by kind and name among the pinned plugins, as the
 *   binary `runbooks-<kind>-<name>` in `binDir`. Each start copies it into
 *   a new folder in `runDir`, and runs the copy once its SHA-256 is the
 *   pinned one: a change to `binDir` during or after the copy cannot change
 *   what runs. The copy is made in one synchronous call (`copyWhole`), so
 *   that it is never open for writing while anything else in the process
 *   runs: Linux refuses to run a file held open for writing (ETXTBSY), as
 *   a child forked meanwhile holds it. It runs with no shell and only the
 *   environment it is given. The folder is removed when the session's scope
 *   closes, after the plugin is stopped.
 * - `configure` goes first, with `PROTOCOL_VERSION`, the caller and each
 *   method's limit, and its answer must name the same version.
 * - Responses are matched to requests by id, and notifications to their
 *   request's stream. Every message is parsed against its schema.
 * - Every call has the timeout `configure` named for its method, and a
 *   method the protocol does not list cannot be called. `LIMITS` caps a
 *   line either way, the standard error kept, a stream's items, and the
 *   bytes a stream holds for its reader.
 * - One reader takes standard output for every call, and never waits on a
 *   stream's reader: a stream holds what its reader has not taken, up to
 *   `LIMITS.maxStreamBytes`, and past that the session ends.
 * - Ending a session closes standard input, waits `LIMITS.exitGraceMillis`
 *   for the plugin to exit, then kills its process group: the plugin and
 *   whatever it started. On Windows only the plugin itself is killed.
 * - Standard output ending ends the session: `PluginExited` once the plugin
 *   exits, or `PluginProtocolViolation` if it is still running
 *   `LIMITS.exitGraceMillis` later.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdir,
  mkdtemp,
  rm,
} from "node:fs"
import * as path from "node:path"
import type { Readable, Writable } from "node:stream"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect"
import {
  ConfigureParams,
  ConfigureResult,
  ErrorResponse,
  Notification,
  ResultResponse,
} from "@runbooks/core/plugin/generated/base"
import {
  callTimeoutsOf,
  type ConfigureFields,
  LIMITS,
  type Method,
  type Platform,
  type PluginEntry,
  PluginExited,
  PluginHashMismatch,
  type PluginKind,
  PluginNotInstalled,
  PluginProcess,
  type PluginProtocol,
  PluginProtocolViolation,
  type PluginRemoteError,
  type PluginSession,
  PluginSpawnFailed,
  PluginTimedOut,
  PluginTooLarge,
  type PluginTransportError,
  PluginUnsupportedProtocolVersion,
  PROTOCOL_VERSION,
  type StreamItem,
  type StreamMethod,
} from "@runbooks/core/plugin/transport"
import { bugInRunbooks } from "@runbooks/core/errors/bug"

export interface PluginProcessConfig {
  /** The folder the binaries are in: `resources/bin`. */
  readonly binDir: string
  /**
   * Where a start copies the binary it runs: a folder only this user can
   * write, on a filesystem that allows running programs. The first start
   * makes it, owner-only, if it is not there. Each start makes its own
   * folder in it, removed when the session ends.
   */
  readonly runDir: string
  readonly platform: Platform
  /** The pinned plugins, from `resources/plugins.lock`. */
  readonly plugins: ReadonlyArray<PluginEntry>
  /** The calling app and its version, sent in `configure`: runbooks/0.31.0. */
  readonly caller: string
  /**
   * What the person can do when a binary is not there or is not the pinned
   * one, a sentence, as `BoilerplateCli.whenMissing`: `PluginNotInstalled`
   * and `PluginHashMismatch` carry it.
   */
  readonly whenMissing: string
}

export const nodePluginProcess = (config: PluginProcessConfig): Layer.Layer<PluginProcess> =>
  Layer.succeed(
    PluginProcess,
    PluginProcess.of({
      open: (protocol, plugin, env, configure) =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(yield* Effect.scope)
          return yield* Effect.gen(function* () {
            const binary = yield* verify(config, protocol.kind, plugin, scope)
            return yield* start(config, protocol, plugin, binary, env, configure, scope)
          }).pipe(Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))))
        }),
    }),
  )

const isWindows = (platform: Platform) => platform.startsWith("windows-")

/**
 * The file a plugin is released as: `runbooks-credential-aws`, with `.exe`
 * on Windows. Only this file may write such a name; a lint holds the rest of
 * the packages to that, so nothing else can start a plugin.
 */
export const binaryName = (kind: PluginKind, name: string, platform: Platform) =>
  `runbooks-${kind}-${name}${isWindows(platform) ? ".exe" : ""}`

/**
 * Copies the pinned binary into a new folder in `runDir`, and returns the
 * copy's path once its SHA-256 is the pinned one. The folder is removed
 * when `scope` closes: at once when the open fails, and after the plugin
 * is stopped when the session ends.
 */
const verify = (
  config: PluginProcessConfig,
  kind: PluginKind,
  plugin: string,
  scope: Scope.Scope,
): Effect.Effect<string, PluginNotInstalled | PluginHashMismatch | PluginSpawnFailed> =>
  Effect.gen(function* () {
    const entry = config.plugins.find((pinned) => pinned.kind === kind && pinned.name === plugin)
    const expected = entry?.sha256[config.platform]
    const name = binaryName(kind, plugin, config.platform)
    const binary = path.join(config.binDir, name)
    const { whenMissing } = config
    const notInstalled = new PluginNotInstalled({
      plugin,
      platform: config.platform,
      binary,
      whenMissing,
    })
    if (expected === undefined) return yield* notInstalled
    const spawnFailed = (error: Error) => new PluginSpawnFailed({ plugin, message: error.message })
    const folder = yield* makeRunFolder(config.runDir).pipe(Effect.mapError(spawnFailed))
    // Added before `start` adds the stop, so it runs after it: Windows cannot remove a running program.
    yield* Scope.addFinalizer(scope, removeFolder(folder))
    const copy = path.join(folder, name)
    yield* copyWhole(binary, copy).pipe(
      Effect.mapError(({ stage, error }) =>
        stage === "read" && Predicate.hasProperty(error, "code") && error.code === "ENOENT"
          ? notInstalled
          : spawnFailed(error),
      ),
    )
    const actual = yield* hashOf(copy).pipe(Effect.mapError(spawnFailed))
    if (actual !== expected)
      return yield* new PluginHashMismatch({ plugin, expected, actual, binary, whenMissing })
    return copy
  })

/**
 * A new folder in `runDir`, which only this user can open (0700 on POSIX).
 * `runDir` and any parent it lacks are made first, the same.
 */
const makeRunFolder = (runDir: string): Effect.Effect<string, Error> =>
  Effect.callback((resume) => {
    mkdir(runDir, { recursive: true, mode: 0o700 }, (made) => {
      if (made !== null) return resume(Effect.fail(made))
      mkdtemp(path.join(runDir, "plugin-"), (error, folder) =>
        resume(error === null ? Effect.succeed(folder) : Effect.fail(error)),
      )
    })
  })

/** Removes a start's folder. One that cannot be removed stays, as it would after a crash. */
const removeFolder = (folder: string): Effect.Effect<void> =>
  Effect.callback((resume) => {
    rm(folder, { recursive: true, force: true }, () => resume(Effect.void))
  })

/** Why a copy failed: reading `binDir`'s file, or writing the copy. */
interface CopyFailed {
  readonly stage: "read" | "write"
  readonly error: Error
}

/**
 * Copies `from` to the new file `to`, owner-only (0700; it must not exist
 * yet), in one synchronous call: the copy's descriptor is open and closed
 * before any other callback of the process runs, so nothing the process
 * forks can hold it. A copy made over many turns of the event loop is open
 * for writing in each, and a script another block starts then, or another
 * plugin's start, forks a child that holds the descriptor until it runs its
 * own program: Linux refuses to run `to` meanwhile (ETXTBSY), whatever
 * name the bytes were written under. It blocks for the copy, which the
 * kernel makes without reading the file into the process.
 */
const copyWhole = (from: string, to: string): Effect.Effect<void, CopyFailed> =>
  Effect.try({
    try: () => {
      copyFileSync(from, to, constants.COPYFILE_EXCL)
      chmodSync(to, 0o700)
    },
    catch: (thrown): CopyFailed => ({
      // `from` is read when it is gone, as `to`'s folder was just made.
      stage: existsSync(from) ? "write" : "read",
      error: thrown instanceof Error ? thrown : new Error(String(thrown)),
    }),
  })

/**
 * The SHA-256 of the file `file`, read in pieces. A file read is no file
 * held for writing: the copy it hashes is the copy that runs.
 */
const hashOf = (file: string): Effect.Effect<string, Error> =>
  Effect.callback((resume) => {
    const hash = createHash("sha256")
    const input = createReadStream(file)
    input.on("data", (chunk) => hash.update(chunk))
    input.on("error", (error) => resume(Effect.fail(error)))
    input.on("end", () => resume(Effect.succeed(hash.digest("hex"))))
    return Effect.sync(() => input.destroy())
  })

const isConfigureParams = Schema.is(ConfigureParams)

type Child = ChildProcessByStdio<Writable, Readable, Readable>

interface ChildExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

/** Starts the binary with no shell, as its own process group leader on POSIX. */
const spawnChild = (
  plugin: string,
  binary: string,
  env: { readonly [name: string]: Redacted.Redacted<string> },
  windows: boolean,
  exited: Deferred.Deferred<ChildExit>,
): Effect.Effect<Child, PluginSpawnFailed> =>
  Effect.callback((resume) => {
    const failed = (error: unknown) =>
      resume(Effect.fail(new PluginSpawnFailed({ plugin, message: String(error) })))
    try {
      const child = spawn(binary, [], {
        env: Object.fromEntries(
          Object.entries(env).map(([name, value]) => [name, Redacted.value(value)]),
        ),
        stdio: ["pipe", "pipe", "pipe"],
        detached: !windows,
        windowsHide: true,
      })
      child.once("exit", (code, signal) =>
        Deferred.doneUnsafe(exited, Exit.succeed({ code, signal })),
      )
      child.once("spawn", () => resume(Effect.succeed(child)))
      // A spawn that fails reports here, once. Later errors (a kill that
      // fails) have nothing to change: the exit or the kill's fallback does.
      child.on("error", failed)
      // A write after the plugin exited fails here; its exit ends the session.
      child.stdin.on("error", () => {})
    } catch (error) {
      failed(error)
    }
  })

const start = <K extends string, P, C>(
  config: PluginProcessConfig,
  protocol: PluginProtocol<K, P, C>,
  plugin: string,
  binary: string,
  env: { readonly [name: string]: Redacted.Redacted<string> },
  configure: (fields: ConfigureFields) => P,
  scope: Scope.Scope,
): Effect.Effect<PluginSession<K, C>, PluginTransportError | PluginRemoteError<K>> =>
  Effect.gen(function* () {
    type SessionError = PluginTransportError | PluginRemoteError<K>
    const windows = isWindows(config.platform)
    const limits = callTimeoutsOf(protocol)
    /** A method's limit, as `configure` told the plugin. A method the protocol does not list is a bug in its client. */
    const limitOf = (method: string): Effect.Effect<number> => {
      const limit = Object.hasOwn(limits, method) ? limits[method] : undefined
      return limit === undefined
        ? bugInRunbooks(`${method} is not a method of the ${protocol.kind} protocol`)
        : Effect.succeed(limit)
    }
    const exited = yield* Deferred.make<ChildExit>()
    const child = yield* spawnChild(plugin, binary, env, windows, exited)

    /** A request waiting for its answer. */
    interface Pending {
      readonly method: string
      readonly timer: Fiber.Fiber<void>
      /** Delivers the result. A failure has failed the request's caller, and ends the session. */
      readonly result: (raw: unknown) => Effect.Effect<void, PluginTransportError>
      /** The notification method of a stream, and how its params, from a line of `bytes`, reach the stream. */
      readonly notification: Option.Option<{
        readonly method: string
        readonly deliver: (
          params: unknown,
          bytes: number,
        ) => Effect.Effect<void, PluginProtocolViolation | PluginTooLarge>
      }>
      readonly fail: (error: SessionError) => Effect.Effect<void>
    }
    const pending = new Map<number, Pending>()
    let nextId = 1
    /** Set once standard input closes: nothing more is written. */
    let closing = false
    /** Fails with what ended the session. */
    const over = yield* Deferred.make<never, PluginTransportError>()
    let stderr = Buffer.alloc(0)
    /** Whether the plugin wrote more standard error than `stderr` keeps. */
    let stderrCut = false

    const violation = (message: string) => new PluginProtocolViolation({ plugin, message })

    /** The standard error kept, from the first whole character. */
    const stderrText = () => {
      let from = 0
      while (from < stderr.length && ((stderr[from] ?? 0) & 0xc0) === 0x80) from++
      return stderr.subarray(from).toString("utf8")
    }

    const exitedError = (exit: ChildExit) =>
      new PluginExited({
        plugin,
        ...(exit.code === null ? {} : { code: exit.code }),
        ...(exit.signal === null ? {} : { signal: exit.signal }),
        stderr: stderrText(),
        ...(stderrCut ? { stderrCut } : {}),
      })

    let killed = false
    /** Kills once: a group that has gone may come back as another with the same id. */
    const killTree = Effect.sync(() => {
      const pid = child.pid
      if (pid === undefined || killed) return
      killed = true
      try {
        if (windows) child.kill("SIGKILL")
        else process.kill(-pid, "SIGKILL")
      } catch {
        // ESRCH: the group has already gone.
      }
    })

    /**
     * Closes standard input. Nothing more is written, and nothing more read
     * is answered: the plugin stops, and its exit ends the session.
     */
    const closeInput = Effect.sync(() => {
      closing = true
      child.stdin.end()
    })

    /** Closes standard input, waits for the plugin to exit, then kills its group. */
    const stop = Effect.gen(function* () {
      yield* closeInput
      yield* Deferred.await(exited).pipe(Effect.timeoutOption(LIMITS.exitGraceMillis))
      yield* killTree
      return yield* Deferred.await(exited).pipe(Effect.timeoutOption(LIMITS.exitGraceMillis))
    })

    /** Ends the session with `error`: every open call fails with it, and the plugin stops. */
    const end = (error: PluginTransportError): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (Deferred.isDoneUnsafe(over)) return
        yield* Deferred.fail(over, error)
        const stopped = closing
        yield* closeInput
        const open = [...pending.values()]
        pending.clear()
        for (const entry of open) yield* entry.fail(error)
        if (!stopped) yield* Effect.forkIn(stop, scope)
      })

    /** Takes a request off the open ones, when its answer has come. */
    const settle = (id: number): Effect.Effect<Option.Option<Pending>> =>
      Effect.gen(function* () {
        const entry = pending.get(id)
        if (entry === undefined) return Option.none()
        pending.delete(id)
        yield* Fiber.interrupt(entry.timer)
        return Option.some(entry)
      })

    /**
     * A caller stopped waiting before the answer. The protocol cancels a
     * call only by closing standard input, so the session ends when the
     * plugin exits.
     */
    const cancel = (id: number) =>
      Effect.gen(function* () {
        if (Option.isNone(yield* settle(id)) || closing) return
        yield* closeInput
        yield* Effect.forkIn(stop, scope)
      })

    const remoteError = (method: string, error: ErrorResponse["error"]): PluginRemoteError<K> => {
      const { kind: rawKind, ...data } = error.data
      const known = (kind: string): kind is K =>
        (protocol.errorKinds as ReadonlyArray<string>).includes(kind)
      return {
        _tag: "PluginRemoteError",
        plugin,
        method,
        kind: known(rawKind) ? rawKind : "unknown",
        rawKind,
        message: error.message,
        data,
      }
    }

    const decodeOr = <T>(schema: Schema.Codec<T, unknown>, raw: unknown, what: string) =>
      Effect.mapError(Schema.decodeUnknownEffect(schema)(raw), () =>
        violation(`${what} does not match its schema`),
      )

    /** One line of the plugin's standard output, `bytes` long. A failure ends the session. */
    const handle = (line: string, bytes: number): Effect.Effect<void, PluginTransportError> =>
      Effect.gen(function* () {
        if (closing) return
        let message: unknown
        try {
          message = JSON.parse(line)
        } catch {
          return yield* violation("a line on standard output is not JSON")
        }
        if (!Predicate.isObject(message)) {
          return yield* violation("a line on standard output is not a JSON object")
        }
        if ("method" in message) {
          if ("id" in message) {
            return yield* violation("the plugin sent a request: a message with an id and a method")
          }
          const notification = yield* decodeOr(Notification, message, "a notification")
          const { request } = notification.params
          const entry = typeof request === "number" ? pending.get(request) : undefined
          // The method and the request are the plugin's, so neither is quoted.
          if (entry === undefined) {
            return yield* violation("a notification names a request that is not open")
          }
          if (Option.isNone(entry.notification)) {
            return yield* violation("a notification names a call that streams nothing")
          }
          if (entry.notification.value.method !== notification.method) {
            return yield* violation(`a notification is not one ${entry.method} streams`)
          }
          return yield* entry.notification.value.deliver(notification.params, bytes)
        }
        if ("result" in message && "error" in message) {
          return yield* violation("a response holds both a result and an error")
        }
        if ("error" in message) {
          const response = yield* decodeOr(ErrorResponse, message, "an error response")
          // The plugin's message is not quoted: it may echo what it could not read.
          if (response.id === null) {
            return yield* violation("the plugin could not read a request")
          }
          const entry = yield* settleOrViolation(response.id)
          return yield* entry.fail(remoteError(entry.method, response.error))
        }
        if ("result" in message) {
          const response = yield* decodeOr(ResultResponse, message, "a response")
          const entry = yield* settleOrViolation(response.id)
          return yield* entry.result(response.result)
        }
        return yield* violation(
          "a message on standard output is neither a response nor a notification",
        )
      })

    const settleOrViolation = (id: string | number) =>
      Effect.gen(function* () {
        const entry = typeof id === "number" ? yield* settle(id) : Option.none<Pending>()
        if (Option.isNone(entry))
          return yield* violation("a response names a request that is not open")
        return entry.value
      })

    /** Registers a request and writes it. The request's own timer ends the session if it outlives it. */
    const send = (
      method: string,
      params: unknown,
      timeoutMillis: number,
      entry: Omit<Pending, "method" | "timer">,
    ): Effect.Effect<number, PluginTransportError> =>
      Effect.gen(function* () {
        if (closing) return yield* Deferred.await(over)
        const id = nextId++
        const line = JSON.stringify({ jsonrpc: "2.0", id, method, params })
        if (Buffer.byteLength(line) > LIMITS.maxLineBytes) {
          return yield* new PluginTooLarge({ plugin, limit: "line", max: LIMITS.maxLineBytes })
        }
        const timer = yield* Effect.sleep(timeoutMillis).pipe(
          Effect.andThen(end(new PluginTimedOut({ plugin, method, afterMillis: timeoutMillis }))),
          Effect.forkIn(scope),
        )
        pending.set(id, { ...entry, method, timer })
        child.stdin.write(`${line}\n`)
        return id
      })

    const encode = <A>(method: Method<A, unknown>, params: A) =>
      Schema.encodeUnknownEffect(method.params)(params).pipe(
        // The params are typed: one that fails its own schema is a bug here,
        // and the schema's message could quote a secret field.
        Effect.catch(() => bugInRunbooks(`the params of ${method.name} do not match their schema`)),
      )

    /** A call whose result is decoded by `decode`. */
    const request = <R>(
      method: string,
      params: unknown,
      timeoutMillis: number,
      decode: (raw: unknown) => Effect.Effect<R, PluginTransportError>,
    ): Effect.Effect<R, SessionError> =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<R, SessionError>()
        const id = yield* send(method, params, timeoutMillis, {
          notification: Option.none(),
          result: (raw) =>
            decode(raw).pipe(
              Effect.tapError((error) => Deferred.fail(answer, error)),
              Effect.flatMap((result) => Deferred.succeed(answer, result)),
            ),
          fail: (error) => Effect.asVoid(Deferred.fail(answer, error)),
        })
        return yield* Deferred.await(answer).pipe(Effect.onInterrupt(() => cancel(id)))
      })

    const call = <A, R>(method: Method<A, R>, params: A): Effect.Effect<R, SessionError> =>
      Effect.gen(function* () {
        const timeoutMillis = yield* limitOf(method.name)
        const encoded = yield* encode(method, params)
        return yield* request(method.name, encoded, timeoutMillis, (raw) =>
          decodeOr(method.result, raw, `the result of ${method.name}`),
        )
      })

    const stream = <A, N, R>(
      method: StreamMethod<A, N, R>,
      params: A,
    ): Stream.Stream<StreamItem<N, R>, SessionError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const timeoutMillis = yield* limitOf(method.name)
          const encoded = yield* encode(method, params)
          // Unbounded, so an offer never waits: `deliver` refuses a notification
          // past `LIMITS.maxStreamItems` (10,000), and `held` bounds the bytes.
          // A notification keeps its line's bytes; the result, the last item,
          // has none to give back.
          const items = yield* Queue.unbounded<
            | { readonly _tag: "Notification"; readonly params: N; readonly bytes: number }
            | { readonly _tag: "Result"; readonly result: R },
            SessionError | Cause.Done
          >()
          let count = 0
          /** Bytes of the notifications in `items`, each counted as its line. */
          let held = 0
          const id = yield* send(method.name, encoded, timeoutMillis, {
            notification: Option.some({
              method: method.notification.method,
              deliver: (raw, bytes) =>
                Effect.gen(function* () {
                  count++
                  if (count > LIMITS.maxStreamItems) {
                    return yield* new PluginTooLarge({
                      plugin,
                      limit: "streamItems",
                      max: LIMITS.maxStreamItems,
                    })
                  }
                  held += bytes
                  if (held > LIMITS.maxStreamBytes) {
                    return yield* new PluginTooLarge({
                      plugin,
                      limit: "streamBytes",
                      max: LIMITS.maxStreamBytes,
                    })
                  }
                  const notification = yield* decodeOr(
                    method.notification.params,
                    raw,
                    `a ${method.notification.method} notification`,
                  )
                  yield* Queue.offer(items, { _tag: "Notification", params: notification, bytes })
                }),
            }),
            result: (raw) =>
              decodeOr(method.result, raw, `the result of ${method.name}`).pipe(
                Effect.tapError((error) => Queue.fail(items, error)),
                Effect.flatMap((result) => Queue.offer(items, { _tag: "Result", result })),
                Effect.andThen(Queue.end(items)),
              ),
            fail: (error) => Effect.asVoid(Queue.fail(items, error)),
          })
          // One item a pull, so `held` drops only as the reader takes each.
          const take = Effect.map(Queue.take(items), (taken): StreamItem<N, R> => {
            if (taken._tag === "Result") return taken
            held -= taken.bytes
            return { _tag: "Notification", params: taken.params }
          })
          return Stream.fromEffectRepeat(take).pipe(
            Stream.ensuring(Effect.andThen(Queue.shutdown(items), cancel(id))),
          )
        }),
      )

    /** Lines of standard output, each at most `LIMITS.maxLineBytes` bytes without its newline. */
    let line: Buffer[] = []
    let lineBytes = 0
    const lines = (chunk: Buffer): Effect.Effect<void, PluginTransportError> =>
      Effect.gen(function* () {
        let from = 0
        while (from <= chunk.length) {
          const newline = chunk.indexOf(10, from)
          const piece = chunk.subarray(from, newline === -1 ? chunk.length : newline)
          lineBytes += piece.length
          if (lineBytes > LIMITS.maxLineBytes) {
            return yield* new PluginTooLarge({ plugin, limit: "line", max: LIMITS.maxLineBytes })
          }
          line.push(piece)
          if (newline === -1) return
          const whole = Buffer.concat(line)
          line = []
          lineBytes = 0
          yield* handle(whole.toString("utf8"), whole.length)
          from = newline + 1
        }
      })

    // Standard error: its last `LIMITS.maxStderrBytes` bytes, for `PluginExited`.
    const stderrDrained = yield* Stream.fromAsyncIterable(child.stderr, () => undefined).pipe(
      Stream.runForEach((chunk: Buffer) =>
        Effect.sync(() => {
          const kept = Buffer.concat([stderr, chunk])
          if (kept.length > LIMITS.maxStderrBytes) stderrCut = true
          stderr = kept.subarray(Math.max(0, kept.length - LIMITS.maxStderrBytes))
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    )

    // Standard output until it ends, then the plugin's exit ends the session.
    // A plugin still running `LIMITS.exitGraceMillis` later ends it as a violation.
    yield* Stream.fromAsyncIterable(child.stdout, () => undefined).pipe(
      Stream.runForEach(lines),
      Effect.catch((error) => (error === undefined ? Effect.void : end(error))),
      Effect.andThen(
        Effect.gen(function* () {
          const exit = yield* Deferred.await(exited).pipe(
            Effect.timeoutOption(LIMITS.exitGraceMillis),
          )
          if (Option.isNone(exit)) {
            return yield* end(violation("the plugin closed its standard output and kept running"))
          }
          yield* Fiber.await(stderrDrained).pipe(Effect.timeoutOption(LIMITS.exitGraceMillis))
          yield* end(exitedError(exit.value))
        }),
      ),
      Effect.forkIn(scope),
    )

    // Added after the readers, so it runs before the scope interrupts them.
    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        const exit = yield* stop
        // A plugin still there after SIGKILL is stuck in the kernel: say it exited, with no code.
        yield* end(exitedError(Option.getOrElse(exit, () => ({ code: null, signal: null }))))
      }),
    )

    const fields: ConfigureFields = {
      protocolVersion: PROTOCOL_VERSION,
      caller: config.caller,
      callTimeoutsMillis: limits,
    }
    const params = yield* encode(protocol.configure, configure(fields))
    if (!isConfigureParams(params))
      return yield* bugInRunbooks(
        `the ${protocol.kind} protocol's configure params drop the owner's fields`,
      )
    const configured = yield* request(
      protocol.configure.name,
      params,
      yield* limitOf(protocol.configure.name),
      (raw) =>
        Effect.gen(function* () {
          const base = yield* decodeOr(ConfigureResult, raw, "the result of configure")
          if (base.protocolVersion !== PROTOCOL_VERSION) {
            return yield* new PluginUnsupportedProtocolVersion({
              plugin,
              offered: base.protocolVersion,
              supported: PROTOCOL_VERSION,
            })
          }
          return yield* decodeOr(protocol.configure.result, raw, "the result of configure")
        }),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "PluginRemoteError" && error.rawKind === "unsupportedProtocolVersion"
          ? new PluginUnsupportedProtocolVersion({ plugin, supported: PROTOCOL_VERSION })
          : error,
      ),
    )

    const isOpen = Effect.sync(() => !closing && !Deferred.isDoneUnsafe(exited))

    return { configured, isOpen, call, stream }
  })
