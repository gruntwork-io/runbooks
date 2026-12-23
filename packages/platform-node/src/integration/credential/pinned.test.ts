import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Deferred, Duration, Effect, Exit, Redacted, Result, Schema, Scope, Stream } from "effect"
import { MAX_CUSTOM_CA_BYTES } from "@runbooks/core/domain/system/customCa"
import {
  type ConfigureFields,
  LIMITS,
  type Method,
  type PluginEntry,
  PluginProcess,
  type PluginProtocol,
  type PluginRemoteError,
  type PluginSession,
  type PluginTransportError,
  type StreamMethod,
} from "@runbooks/core/plugin/transport"
import { nodePluginProcess } from "../../layers/NodePluginProcess.ts"
import {
  BIN_DIR,
  blackhole,
  credentialPins,
  OFFLINE,
  offlinePath,
  PINNED,
  pinnedPlugin,
} from "./offline.ts"
import { PLATFORM, WHEN_MISSING } from "./pluginBin.ts"

/** Any JSON, so that a check can send what the app never would. */
type Sent = ConfigureFields & { readonly [field: string]: unknown }
const SentAsItIs = Schema.Unknown as unknown as Schema.Codec<Sent, unknown>
const Any = Schema.Unknown as unknown as Schema.Codec<unknown, unknown>

const APP_LIMIT_MILLIS = 20_000
const TOLD_SIGN_IN_MILLIS = 3_000
const CLOSE_WITHIN_MILLIS = LIMITS.exitGraceMillis - 2_000
const PROMPT_WAIT_MILLIS = 1_000
const TEST_MILLIS = 60_000

const method = <P>(name: string, params: Schema.Codec<P, unknown>): Method<P, unknown> => ({
  name,
  params,
  result: Any,
  timeoutMillis: APP_LIMIT_MILLIS,
})

const SIGN_IN: StreamMethod<unknown, unknown, unknown> = {
  ...method("signIn", Any),
  notification: { method: "signIn.prompt", params: Any },
}

const PROTOCOL: PluginProtocol<string, Sent, unknown> = {
  kind: "credential",
  errorKinds: [],
  configure: method("configure", SentAsItIs),
  methods: [SIGN_IN],
}

interface PluginCase {
  readonly root: string
  readonly open: (sent?: {
    readonly [field: string]: unknown
  }) => Effect.Effect<
    PluginSession<string, unknown>,
    PluginTransportError | PluginRemoteError<string>,
    PluginProcess | Scope.Scope
  >
  readonly waitingSignIn: unknown
}

const withPlugin = async <A, E>(
  pin: PluginEntry,
  check: (opened: PluginCase) => Effect.Effect<A, E, PluginProcess | Scope.Scope>,
): Promise<A> => {
  const { waitingSignIn } = pinnedPlugin(pin).scenarios
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-pinned-")))
  const stateDir = path.join(root, "state")
  mkdirSync(stateDir, { mode: 0o700 })
  const home = path.join(root, "home")
  mkdirSync(home)
  const environment = {
    PATH: Redacted.make(offlinePath(pin.name, root)),
    HOME: Redacted.make(home),
  }
  const hole = await blackhole()
  const opened: PluginCase = {
    root,
    open: (sent = {}) =>
      Effect.flatMap(PluginProcess, (processes) =>
        processes.open(PROTOCOL, pin.name, environment, (fields) => ({
          ...fields,
          stateDir,
          proxy: hole.url,
          settings: {},
          ...sent,
        })),
      ),
    waitingSignIn: {
      method: waitingSignIn.method,
      fields: waitingSignIn.fields,
      pins: waitingSignIn.pins ?? {},
      requirements: waitingSignIn.requirements ?? [],
    },
  }
  try {
    return await Effect.runPromise(
      check(opened).pipe(
        Effect.scoped,
        Effect.provide(
          nodePluginProcess({
            binDir: BIN_DIR,
            runDir: path.join(root, "run"),
            platform: PLATFORM,
            plugins: [pin],
            caller: "runbooks/test",
            whenMissing: WHEN_MISSING,
          }),
        ),
      ),
    )
  } finally {
    await hole.close()
    rmSync(root, { recursive: true, force: true })
  }
}

const outcomeOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isSuccess(result) ? "succeeded" : result.failure,
  )

const pins = await credentialPins()

it("has a waiting sign-in for each plugin the lock pins", () => {
  expect(pins.map((pin) => pin.name).filter((name) => !OFFLINE[name]?.waitingSignIn)).toEqual([])
})

for (const pin of PINNED ? pins : []) {
  describe(`the pinned ${pin.name} plugin`, () => {
    it(
      "refuses protocol version 2",
      async () => {
        const outcome = await withPlugin(pin, ({ open }) =>
          outcomeOf(open({ protocolVersion: "2" })),
        )
        expect(outcome).toMatchObject({ _tag: "PluginUnsupportedProtocolVersion" })
        // A version the plugin answered with would be here: it must refuse, not answer.
        expect(outcome).not.toHaveProperty("offered")
      },
      TEST_MILLIS,
    )

    it(
      "takes a CA file of the app's largest size and refuses one byte more",
      async () => {
        const pem = readFileSync(
          path.join(BIN_DIR, "..", "..", "testdata", "test-fixtures", "tls", "ca.pem"),
        )
        const outcomes = await withPlugin(pin, ({ root, open }) => {
          const withCaOf = (bytes: number) => {
            const file = path.join(root, `ca-${bytes}.pem`)
            writeFileSync(file, Buffer.concat([pem, Buffer.alloc(bytes - pem.length, "\n")]))
            return outcomeOf(open({ caBundleFile: file }))
          }
          return Effect.all({
            largest: withCaOf(MAX_CUSTOM_CA_BYTES),
            tooLarge: withCaOf(MAX_CUSTOM_CA_BYTES + 1),
          })
        })
        expect(outcomes).toMatchObject({
          largest: "succeeded",
          tooLarge: { _tag: "PluginRemoteError", rawKind: "invalidParams" },
        })
      },
      TEST_MILLIS,
    )

    it(
      "stops in time when its session closes during a sign-in",
      async () => {
        const closing = await withPlugin(pin, ({ open, waitingSignIn }) =>
          Effect.gen(function* () {
            const scope = yield* Scope.fork(yield* Effect.scope)
            const session = yield* open().pipe(Scope.provide(scope))
            const prompted = yield* Deferred.make<void>()
            const signIn = yield* session.stream(SIGN_IN, waitingSignIn).pipe(
              Stream.runForEach(() => Deferred.succeed(prompted, undefined)),
              Effect.forkChild,
            )
            yield* Deferred.await(prompted).pipe(Effect.timeoutOption(PROMPT_WAIT_MILLIS))
            const wasWaiting = signIn.pollUnsafe() === undefined
            const [took] = yield* Effect.timed(Scope.close(scope, Exit.void))
            return { wasWaiting, tookMillis: Duration.toMillis(took) }
          }),
        )
        expect(closing.wasWaiting).toBe(true)
        expect(closing.tookMillis).toBeLessThan(CLOSE_WITHIN_MILLIS)
      },
      TEST_MILLIS,
    )

    it(
      "ends a sign-in nobody answers in its own words, before the limit it was told",
      async () => {
        const ended = await withPlugin(pin, ({ open, waitingSignIn }) =>
          Effect.gen(function* () {
            const session = yield* open({
              callTimeoutsMillis: { configure: 30_000, signIn: TOLD_SIGN_IN_MILLIS },
            })
            const [took, outcome] = yield* Effect.timed(
              outcomeOf(Stream.runDrain(session.stream(SIGN_IN, waitingSignIn))),
            )
            return { outcome, tookMillis: Duration.toMillis(took) }
          }),
        )
        expect(ended.outcome).toMatchObject({ _tag: "PluginRemoteError", rawKind: "timedOut" })
        expect(ended.tookMillis).toBeLessThan(TOLD_SIGN_IN_MILLIS)
      },
      TEST_MILLIS,
    )
  })
}
