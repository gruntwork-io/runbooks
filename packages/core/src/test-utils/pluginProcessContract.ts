import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit, Schema, Stream } from "effect"
import {
  callTimeoutsOf,
  LIMITS,
  type Method,
  type PluginProtocol,
  type PluginRemoteError,
  type PluginSession,
  type PluginTransportError,
  PROTOCOL_VERSION,
  type StreamMethod,
} from "../plugin/transport.ts"

const Empty = Schema.Struct({})
const Word = Schema.Struct({ word: Schema.String })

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

const echo = method("echo", Word, Word)
const brokenEcho = method("echo", Word, Schema.Struct({ word: Schema.Int }))
const hang = method("hang", Empty, Empty, 300)
const remoteError = method(
  "remoteError",
  Schema.Struct({ kind: Schema.String, detail: Schema.String }),
  Empty,
)
const count: StreamMethod<{ readonly n: number }, { readonly i: number }, { readonly n: number }> =
  {
    ...method("count", Schema.Struct({ n: Schema.Int }), Schema.Struct({ n: Schema.Int })),
    notification: { method: "count.tick", params: Schema.Struct({ i: Schema.Int }) },
  }
const notifyWrong: StreamMethod<typeof Empty.Type, { readonly i: number }, { readonly n: number }> =
  {
    ...method("notifyWrong", Empty, Schema.Struct({ n: Schema.Int })),
    notification: { method: "count.tick", params: Schema.Struct({ i: Schema.Int }) },
  }

const unwritable = method(
  "unwritable",
  Schema.Struct({ what: Schema.Literals(["bigint", "cycle"]) }),
  Word,
)
const unwritableTick: StreamMethod<
  typeof Empty.Type,
  { readonly i: number },
  { readonly n: number }
> = {
  ...method("unwritableTick", Empty, Schema.Struct({ n: Schema.Int })),
  notification: { method: "count.tick", params: Schema.Struct({ i: Schema.Int }) },
}

type ContractKind = "invalidParams" | "stubbed" | "timedOut"

export const CONTRACT_PROTOCOL: PluginProtocol<
  ContractKind,
  { readonly protocolVersion: string; readonly caller: string },
  typeof Configured.Type
> = {
  kind: "credential",
  errorKinds: ["invalidParams", "stubbed", "timedOut"],
  configure: method(
    "configure",
    Schema.Struct({
      protocolVersion: Schema.String,
      caller: Schema.String,
      callTimeoutsMillis: Schema.Record(Schema.String, Schema.Int),
    }),
    Configured,
  ),
  methods: [echo, hang, remoteError, count, notifyWrong, unwritable, unwritableTick],
}

type ContractSession = PluginSession<ContractKind, typeof Configured.Type>

/** The plugin the contract talks to, which answers each method of CONTRACT_PROTOCOL as the transport owner's stub binary does, bar `unwritable` and `unwritableTick`, which only a plugin in memory answers. */
export interface PluginSubject {
  /** What `speaks` is accepted at configure, and what version its result `answers` with; both are PROTOCOL_VERSION unless given. */
  readonly using: <A, E>(
    plugin: { readonly speaks?: string; readonly answers?: string },
    use: (session: ContractSession) => Effect.Effect<A, E>,
  ) => Promise<Exit.Exit<A, E | PluginTransportError | PluginRemoteError<ContractKind>>>
}

const succeeded = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
  return exit.value
}

const failed = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("it succeeded")
  const error = Cause.findErrorOption(exit.cause)
  if (error._tag === "None") throw new Error(Cause.pretty(exit.cause))
  return error.value
}

const PLUGIN_TEXT = "plugin-text-4242"

export function pluginProcessContract(name: string, make: () => PluginSubject): void {
  describe(`${name}: the plugin transport`, () => {
    it("configures the plugin first, with the protocol version, the caller and each method's limit", async () => {
      const configured = succeeded(
        await make().using({}, (session) => Effect.succeed(session.configured)),
      )
      expect(configured.received).toMatchObject({
        protocolVersion: PROTOCOL_VERSION,
        caller: "runbooks/test",
        callTimeoutsMillis: callTimeoutsOf(CONTRACT_PROTOCOL),
      })
    })

    it("answers a call with its result", async () => {
      const answer = succeeded(
        await make().using({}, (session) => session.call(echo, { word: "hello" })),
      )
      expect(answer).toEqual({ word: "hello" })
    })

    it("dies at a call to a method its protocol does not list", async () => {
      const exit = await make().using({}, (session) =>
        session.call(method("unlisted", Empty, Empty), {}),
      )
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
    })

    it("gives a stream's notifications in order, then its result", async () => {
      const items = succeeded(
        await make().using({}, (session) => Stream.runCollect(session.stream(count, { n: 3 }))),
      )
      expect(items).toEqual([
        { _tag: "Notification", params: { i: 1 } },
        { _tag: "Notification", params: { i: 2 } },
        { _tag: "Notification", params: { i: 3 } },
        { _tag: "Result", result: { n: 3 } },
      ])
    })

    it("takes maxStreamItems notifications, and refuses one more", async () => {
      const exit = await make().using({}, (session) =>
        Effect.gen(function* () {
          const all = yield* Stream.runCount(session.stream(count, { n: LIMITS.maxStreamItems }))
          const over = yield* Effect.flip(
            Stream.runDrain(session.stream(count, { n: LIMITS.maxStreamItems + 1 })),
          )
          return { all, over }
        }),
      )
      const { all, over } = succeeded(exit)
      expect(all).toBe(LIMITS.maxStreamItems + 1)
      expect(over).toMatchObject({
        _tag: "PluginTooLarge",
        limit: "streamItems",
        max: LIMITS.maxStreamItems,
      })
    })

    it("gives a remote error as its kind, unknown for one the protocol lacks, and goes on", async () => {
      const { known, unknown, after } = succeeded(
        await make().using({}, (session) =>
          Effect.gen(function* () {
            return {
              known: yield* Effect.flip(
                session.call(remoteError, { kind: "stubbed", detail: "d" }),
              ),
              unknown: yield* Effect.flip(
                session.call(remoteError, { kind: "newKind", detail: "e" }),
              ),
              after: yield* session.call(echo, { word: "still here" }),
            }
          }),
        ),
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

    it("fails a call that outlives its limit, ends the session, and fails each later call with the same error", async () => {
      const { timedOut, after, open } = succeeded(
        await make().using({}, (session) =>
          Effect.gen(function* () {
            const first = yield* Effect.flip(session.call(hang, {}))
            return {
              timedOut: first,
              after: yield* Effect.flip(session.call(echo, { word: "late" })),
              open: yield* session.isOpen,
            }
          }),
        ),
      )
      expect(timedOut).toMatchObject({ _tag: "PluginTimedOut", method: "hang", afterMillis: 300 })
      expect(after).toBe(timedOut)
      expect(open).toBe(false)
    })

    it("ends the session at a result that breaks its schema, quoting none of it", async () => {
      const { error, after } = succeeded(
        await make().using({}, (session) =>
          Effect.gen(function* () {
            return {
              error: yield* Effect.flip(session.call(brokenEcho, { word: "s3cr3t" })),
              after: yield* Effect.flip(session.call(echo, { word: "late" })),
            }
          }),
        ),
      )
      expect(error).toMatchObject({
        _tag: "PluginProtocolViolation",
        message: "the result of echo does not match its schema",
      })
      expect(JSON.stringify(error)).not.toContain("s3cr3t")
      expect(after).toBe(error)
    })

    it("ends the session at a notification its call does not stream, quoting nothing the plugin sent", async () => {
      const error = failed(
        await make().using({}, (session) => Stream.runDrain(session.stream(notifyWrong, {}))),
      )
      expect(error).toMatchObject({
        _tag: "PluginProtocolViolation",
        message: "a notification is not one notifyWrong streams",
      })
      expect(JSON.stringify(error)).not.toContain(PLUGIN_TEXT)
    })

    it("refuses a plugin whose configure answer names another version", async () => {
      const error = failed(await make().using({ answers: "2" }, () => Effect.void))
      expect(error).toMatchObject({
        _tag: "PluginUnsupportedProtocolVersion",
        offered: "2",
        supported: PROTOCOL_VERSION,
      })
    })

    it("refuses a plugin that refuses this app's version, naming none of its own", async () => {
      const error = failed(await make().using({ speaks: "2" }, () => Effect.void))
      expect(error).toMatchObject({
        _tag: "PluginUnsupportedProtocolVersion",
        supported: PROTOCOL_VERSION,
      })
      expect("offered" in (error as object)).toBe(false)
    })
  })
}

/** What only a plugin in this process can meet: no other process writes a BigInt or a cycle as JSON text. */
export function pluginInProcessContract(name: string, make: () => PluginSubject): void {
  describe(`${name}: the plugin transport, for a plugin in this process`, () => {
    for (const what of ["bigint", "cycle"] as const)
      it(`ends the session at an answer that holds a ${what}, which is not JSON`, async () => {
        const { error, after } = succeeded(
          await make().using({}, (session) =>
            Effect.gen(function* () {
              return {
                error: yield* Effect.flip(session.call(unwritable, { what })),
                after: yield* Effect.flip(session.call(echo, { word: "late" })),
              }
            }),
          ),
        )
        expect(error).toMatchObject({
          _tag: "PluginProtocolViolation",
          message: "an answer is not JSON",
        })
        expect(after).toBe(error)
      })

    it("ends the session at a notification that holds a BigInt, which is not JSON", async () => {
      const error = failed(
        await make().using({}, (session) => Stream.runDrain(session.stream(unwritableTick, {}))),
      )
      expect(error).toMatchObject({
        _tag: "PluginProtocolViolation",
        message: "an answer is not JSON",
      })
    })
  })
}
