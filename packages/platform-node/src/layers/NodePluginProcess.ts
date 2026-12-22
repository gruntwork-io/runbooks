import { type ChildProcessByStdio, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  readonly binDir: string
  readonly runDir: string
  /** Each run folder that exists now, for a caller that ends without closing the scope. */
  readonly runFolders?: Set<string>
  readonly platform: Platform
  readonly plugins: ReadonlyArray<PluginEntry>
  /** The calling app and its version, sent in configure: runbooks/<version>. */
  readonly caller: string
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

export const binaryName = (kind: PluginKind, name: string, platform: Platform) =>
  `runbooks-${kind}-${name}${isWindows(platform) ? ".exe" : ""}`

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
    const folder = yield* makeRunFolder(config).pipe(Effect.mapError(spawnFailed))
    // Added before start's stop, so it runs after it: Windows can't remove a running program.
    yield* Scope.addFinalizer(scope, removeFolder(folder, config.runFolders))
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

const makeRunFolder = ({ runDir, runFolders }: PluginProcessConfig): Effect.Effect<string, Error> =>
  Effect.try({
    try: () => {
      mkdirSync(runDir, { recursive: true, mode: 0o700 })
      const folder = mkdtempSync(path.join(runDir, "plugin-"))
      runFolders?.add(folder)
      return folder
    },
    catch: (thrown) => (thrown instanceof Error ? thrown : new Error(String(thrown))),
  })

const removeFolder = (folder: string, runFolders: Set<string> | undefined): Effect.Effect<void> =>
  Effect.callback((resume) => {
    rm(folder, { recursive: true, force: true }, (error) => {
      if (error === null && !existsSync(folder)) runFolders?.delete(folder)
      resume(Effect.void)
    })
  })

interface CopyFailed {
  readonly stage: "read" | "write"
  readonly error: Error
}

/** Linux won't exec a file open for writing (ETXTBSY), and a child forked mid-copy holds it. */
const copyWhole = (from: string, to: string): Effect.Effect<void, CopyFailed> =>
  Effect.try({
    try: () => {
      copyFileSync(from, to, constants.COPYFILE_EXCL)
      chmodSync(to, 0o700)
    },
    catch: (thrown): CopyFailed => ({
      stage: existsSync(from) ? "write" : "read",
      error: thrown instanceof Error ? thrown : new Error(String(thrown)),
    }),
  })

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
      child.on("error", failed)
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
    const limitOf = (method: string): Effect.Effect<number> => {
      const limit = Object.hasOwn(limits, method) ? limits[method] : undefined
      return limit === undefined
        ? bugInRunbooks(`${method} is not a method of the ${protocol.kind} protocol`)
        : Effect.succeed(limit)
    }
    const exited = yield* Deferred.make<ChildExit>()
    const child = yield* spawnChild(plugin, binary, env, windows, exited)

    interface Pending {
      readonly method: string
      readonly timer: Fiber.Fiber<void>
      readonly result: (raw: unknown) => Effect.Effect<void, PluginTransportError>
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
    let closing = false
    const over = yield* Deferred.make<never, PluginTransportError>()
    let stderr = Buffer.alloc(0)
    let stderrCut = false

    const violation = (message: string) => new PluginProtocolViolation({ plugin, message })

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
    /** Kills once: a gone group's id may come back as another group's. */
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

    const closeInput = Effect.sync(() => {
      closing = true
      child.stdin.end()
    })

    const stop = Effect.gen(function* () {
      yield* closeInput
      yield* Deferred.await(exited).pipe(Effect.timeoutOption(LIMITS.exitGraceMillis))
      yield* killTree
      return yield* Deferred.await(exited).pipe(Effect.timeoutOption(LIMITS.exitGraceMillis))
    })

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

    const settle = (id: number): Effect.Effect<Option.Option<Pending>> =>
      Effect.gen(function* () {
        const entry = pending.get(id)
        if (entry === undefined) return Option.none()
        pending.delete(id)
        yield* Fiber.interrupt(entry.timer)
        return Option.some(entry)
      })

    /** The plugin protocol has no cancel: only closing standard input stops a call. */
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
        Effect.catch(() => bugInRunbooks(`the params of ${method.name} do not match their schema`)),
      )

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
          const items = yield* Queue.unbounded<
            | { readonly _tag: "Notification"; readonly params: N; readonly bytes: number }
            | { readonly _tag: "Result"; readonly result: R },
            SessionError | Cause.Done
          >()
          let count = 0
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

    // Finalizers run in reverse: added after the readers, this runs before they are interrupted.
    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        const exit = yield* stop
        // A process that outlives SIGKILL is stuck in the kernel: it is said to exit, with no code.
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
