import { describe, expect, it } from "bun:test"
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineLookup,
  defineTask,
  type GitCredentialRef,
  LookupFailed,
  type RepositoryRef,
} from "@runbooks/blocks-core/contract"
import type { ProviderConfig, ProviderInfo } from "../credential/provider.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"
import { Forbidden, Lookup, LookupRefused, type EngineClient, type SessionId } from "./protocol.ts"

// A task's lookup (`TaskBlock.lookup`) through the engine, as a person's
// client asks it: what the engine hands the block, and what it refuses and
// bounds whatever the block does. A toy task answers by what it is asked.

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const TOKEN = "ghp-fake-token-for-the-lookup-test"

/** What the toy's lookup was given, one entry for each answer it started. */
const seen: Array<{
  readonly credential: Option.Option<GitCredentialRef>
  readonly repository: Option.Option<RepositoryRef>
}> = []

const Request = Schema.Union([
  Schema.Struct({ ask: Schema.Literal("echo") }),
  Schema.Struct({ ask: Schema.Literal("fail") }),
  Schema.Struct({ ask: Schema.Literal("die") }),
  Schema.Struct({ ask: Schema.Literal("hang") }),
  Schema.Struct({ ask: Schema.Literal("sized"), chars: Schema.Int }),
  Schema.Struct({ ask: Schema.Literal("wait"), gate: Schema.String }),
])

/** The lookups the toy was interrupted in the middle of. */
const stopped: Array<string> = []

/** Gates a `wait` request holds on, by name. */
const gates = new Map<string, Deferred.Deferred<void>>()

const Reply = Schema.Struct({ said: Schema.String })

const find = defineTask({
  name: "Find",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    gitAuthId: Schema.optionalKey(BlockId),
    repository: Schema.optionalKey(BlockId),
  }),
  children: { kind: "none" },
  references: { gitAuthId: "git-credential", repository: "repository" },
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["network"],
  outputs: () => ({}),
  paths: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
  lookup: defineLookup({
    does: "list what the toy knows",
    request: Request,
    reply: Reply,
    answer: (_p, input, request) => {
      seen.push({ credential: input.gitCredential, repository: input.repository })
      switch (request.ask) {
        case "echo":
          return Effect.succeed({
            said: Option.match(input.gitCredential, {
              onNone: () => "no credential",
              onSome: ({ provider, host }) => `${provider} at ${host}`,
            }),
          })
        case "fail":
          return Effect.fail(new LookupFailed({ message: "GitHub said 403: no access." }))
        case "die":
          return Effect.die(new Error(`the toy broke holding ${TOKEN}`))
        case "hang":
          return Effect.never.pipe(
            Effect.onInterrupt(() => Effect.sync(() => void stopped.push("hang"))),
          )
        case "sized":
          // A reply whose JSON, `{"said":"…"}`, is `request.chars` characters.
          return Effect.succeed({
            said: "x".repeat(request.chars - JSON.stringify({ said: "" }).length),
          })
        case "wait":
          return Effect.gen(function* () {
            const gate = gates.get(request.gate)
            if (gate !== undefined) yield* Deferred.await(gate)
            return { said: request.gate }
          })
      }
    },
  }),
})

/** Where a `Stuck` run is: started, stopping, and stopped once `release` opens. */
const stuck = {
  started: Deferred.makeUnsafe<void>(),
  stopping: Deferred.makeUnsafe<void>(),
  release: Deferred.makeUnsafe<void>(),
  stopped: false,
}

/** A task whose run goes on until it is stopped, and whose stop ends only once `stuck.release` opens. */
const stuckTask = defineTask({
  name: "Stuck",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: () => ({}),
  paths: () => ({}),
  run: () =>
    Stream.fromEffectDrain(
      Deferred.succeed(stuck.started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Deferred.succeed(stuck.stopping, undefined).pipe(
            Effect.andThen(Deferred.await(stuck.release)),
            Effect.andThen(Effect.sync(() => (stuck.stopped = true))),
          ),
        ),
      ),
    ),
  instruction: () => [],
})

/** A task that declares no lookup, and one whose configuration is wrong. */
const registry = { ...TOY_REGISTRY, Find: find, Stuck: stuckTask }

const GIT_INFO: ProviderInfo = {
  methods: [
    {
      name: "token",
      label: "Token",
      fields: [{ name: "token", label: "Token", required: true, secret: true }],
    },
  ],
  levels: [],
  sources: [],
  requirements: [],
  names: ["GITHUB_TOKEN", "GITLAB_TOKEN"],
}

const git = (_config: ProviderConfig) => ({
  info: GIT_INFO,
  signIn: () =>
    Stream.make({
      _tag: "SignedIn" as const,
      identity: { principal: "ada", kind: "user" as const, method: "token", targets: {} },
    }),
  env: Effect.succeed({
    values: [
      {
        name: "GITHUB_TOKEN",
        value: Redacted.make(TOKEN),
        sensitive: true,
        to: ["env" as const],
        file: false,
      },
    ],
    expiresAt: Option.none(),
  }),
})

const served = (
  runbook: string,
  options: { readonly testClock?: boolean; readonly instructionMode?: true } = {},
) =>
  EngineHandlers.pipe(
    Layer.provideMerge(
      Engine.layer({
        registry,
        appVersion: "0.31.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
      }),
    ),
    Layer.provideMerge(
      testSettingsStore({
        agentAccess: true,
        ...(options.instructionMode === undefined ? {} : { instructionMode: true }),
      }),
    ),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provide(testCredentialProviders({ git }, [])),
    Layer.provide(testSessionStore()),
    Layer.provide(makeTestFileSystem({ [RUNBOOK]: runbook })),
    Layer.provideMerge(options.testClock === true ? TestClock.layer() : Layer.empty),
  )

interface Clients {
  readonly person: EngineClient
  readonly agent: EngineClient
  readonly session: SessionId
  readonly trust: Effect.Effect<unknown, unknown>
  /** Signs the `git` block in and waits until the `find` task that names it is not blocked. */
  readonly signIn: Effect.Effect<void, unknown>
}

const withLookups = <A, E>(
  runbook: string,
  use: (clients: Clients) => Effect.Effect<A, E>,
  options: {
    readonly testClock?: boolean
    readonly untrusted?: true
    readonly instructionMode?: true
  } = {},
): Promise<A> => {
  seen.length = 0
  stopped.length = 0
  gates.clear()
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const opened = yield* person.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        const trustIt = person.TrustSession({ session, hash: trust.hash })
        if (options.untrusted === undefined) yield* trustIt
        const signIn = Effect.gen(function* () {
          yield* person.ActOnCredential({
            session,
            block: blockId("git"),
            action: { _tag: "SignIn", method: "token", fields: { token: Redacted.make(TOKEN) } },
          })
          for (let attempt = 0; attempt < 200; attempt++) {
            const view = yield* person.GetBlock({ session, block: blockId("find") })
            if (asTask(view).status._tag !== "Blocked") return
            yield* Effect.sleep("10 millis")
          }
          throw new Error("find stayed blocked on git")
        })
        return yield* use({ person, agent, session, trust: trustIt, signIn })
      }).pipe(Effect.provide(served(runbook, options))),
    ),
  )
}

const SIGNED = '<GitLogin id="git" />\n\n<Find id="find" gitAuthId="git" />'
const asks = (client: EngineClient, session: SessionId, request: unknown, block = "find") =>
  client.Lookup({ session, block: blockId(block), request: request as never })

describe("a task's lookup, asked by a person", () => {
  it("answers with the git credential the task names, once its block is signed in, and the window gets only the answer", async () => {
    await withLookups(SIGNED, ({ person, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const reply = yield* asks(person, session, { ask: "echo" })
        expect(reply).toEqual({ said: "github at github.com" })
        // The block was given the token, which the reply and the request never held.
        const given = seen[0]?.credential
        expect(given !== undefined && Option.isSome(given)).toBe(true)
        if (given !== undefined && Option.isSome(given))
          expect(Redacted.value(given.value.token)).toBe(TOKEN)
        expect(JSON.stringify(reply)).not.toContain(TOKEN)
      }),
    )
  })

  it("gives the lookup none when the task names no credential, and the credential block's own words when it is not signed in", async () => {
    await withLookups(
      '<GitLogin id="git" />\n\n<Find id="find" gitAuthId="git" />\n\n<Find id="bare" />',
      ({ person, session }) =>
        Effect.gen(function* () {
          expect(yield* asks(person, session, { ask: "echo" }, "bare")).toEqual({
            said: "no credential",
          })
          const refused = yield* Effect.flip(asks(person, session, { ask: "echo" }))
          expect(refused).toBeInstanceOf(LookupRefused)
          expect(refused).toMatchObject({ reason: "notSignedIn", block: "find" })
          expect(refused instanceof LookupRefused && refused.message).toContain("git")
          // Only the block that names none got to answer.
          expect(seen).toHaveLength(1)
        }),
    )
  })

  it("gives the lookup the repository the task names once its block is done, and none before, after a reset, or when the task names none", async () => {
    await withLookups(
      '<Clone id="clone" url="https://github.com/acme/infra.git" />\n\n<Find id="find" repository="clone" />\n\n<Find id="bare" />',
      ({ person, session }) =>
        Effect.gen(function* () {
          const repositoryAsked = (block: string) =>
            Effect.gen(function* () {
              yield* asks(person, session, { ask: "echo" }, block)
              return seen.at(-1)?.repository
            })
          expect(yield* repositoryAsked("find")).toEqual(Option.none())
          yield* person.RunBlock({ session, block: blockId("clone") })
          yield* person.WaitForBlock({ session, block: blockId("clone"), timeoutMillis: 5000 })
          const given = yield* repositoryAsked("find")
          expect(given !== undefined && Option.isSome(given)).toBe(true)
          if (given !== undefined && Option.isSome(given)) {
            expect(given.value.block).toBe(blockId("clone"))
            expect(given.value.path).toMatch(/^\/work\/.+\/infra$/)
          }
          // A task that names none gets none, whatever else was made.
          expect(yield* repositoryAsked("bare")).toEqual(Option.none())
          yield* person.ResetBlock({ session, block: blockId("clone") })
          expect(yield* repositoryAsked("find")).toEqual(Option.none())
        }),
    )
  })

  it("is refused to an agent, as a command only a person sends, and the block answers nothing", async () => {
    await withLookups(SIGNED, ({ agent, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const refused = yield* Effect.flip(asks(agent, session, { ask: "echo" }))
        expect(refused).toEqual(
          new Forbidden({ command: "Lookup", origin: "agent", reason: "personOnly" }),
        )
        expect(seen).toHaveLength(0)
      }),
    )
  })

  it("is refused in instruction mode, naming the mode, and the block answers nothing", async () => {
    await withLookups(
      '<Find id="find" />',
      ({ person, session }) =>
        Effect.gen(function* () {
          const refused = yield* Effect.result(asks(person, session, { ask: "echo" }))
          expect(Result.isFailure(refused) ? refused.failure : refused.success).toMatchObject({
            _tag: "InstructionModeOn",
            command: "Lookup",
          })
          expect(seen).toHaveLength(0)
        }),
      { instructionMode: true },
    )
  })

  it("answers while a reset holds the session until the run it stops has ended", async () => {
    stuck.started = Deferred.makeUnsafe<void>()
    stuck.stopping = Deferred.makeUnsafe<void>()
    stuck.release = Deferred.makeUnsafe<void>()
    stuck.stopped = false
    await withLookups('<Stuck id="stuck" />\n\n<Find id="find" />', ({ person, session }) =>
      Effect.gen(function* () {
        yield* person.RunBlock({ session, block: blockId("stuck") })
        yield* Deferred.await(stuck.started)
        const reset = yield* Effect.forkChild(
          person.ResetBlock({ session, block: blockId("stuck") }),
        )
        yield* Deferred.await(stuck.stopping)
        const reply = yield* asks(person, session, { ask: "echo" }).pipe(
          Effect.timeoutOption("2 seconds"),
        )
        const stoppedFirst = stuck.stopped
        yield* Deferred.succeed(stuck.release, undefined)
        yield* Fiber.join(reset)
        expect({ reply, stoppedFirst }).toEqual({
          reply: Option.some({ said: "no credential" }),
          stoppedFirst: false,
        })
        expect(stuck.stopped).toBe(true)
      }),
    )
  })

  it("is refused before trust, asks the block nothing, and answers once the runbook is trusted", async () => {
    await withLookups(
      SIGNED,
      ({ person, session, signIn, trust }) =>
        Effect.gen(function* () {
          const before = yield* Effect.flip(asks(person, session, { ask: "echo" }))
          expect(before).toMatchObject({ _tag: "LookupRefused", reason: "notTrusted" })
          expect(seen).toHaveLength(0)
          yield* trust
          yield* signIn
          expect(yield* asks(person, session, { ask: "echo" })).toEqual({
            said: "github at github.com",
          })
        }),
      { untrusted: true },
    )
  })

  it("is refused for a block with no lookup, one that is not a task, and one that is not there", async () => {
    await withLookups(
      '<GitLogin id="git" />\n\n<Clone id="clone" url="https://github.com/acme/infra.git" />\n\n<Find id="find" />',
      ({ person, session }) =>
        Effect.gen(function* () {
          for (const block of ["clone", "git"])
            expect(yield* Effect.flip(asks(person, session, { ask: "echo" }, block))).toMatchObject(
              { _tag: "LookupRefused", reason: "noLookup" },
            )
          expect(
            yield* Effect.flip(asks(person, session, { ask: "echo" }, "nobody")),
          ).toMatchObject({ _tag: "UnknownBlock" })
        }),
    )
  })

  it("is refused for a task with configuration errors, naming the block", async () => {
    await withLookups('<Find id="find" gitAuthId="nobody" />', ({ person, session }) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(asks(person, session, { ask: "echo" }))
        expect(refused).toMatchObject({ _tag: "LookupRefused", reason: "notConfigured" })
        expect(seen).toHaveLength(0)
      }),
    )
  })

  it("tells a request the block takes from one it does not, as a refusal a client branches on", async () => {
    await withLookups(SIGNED, ({ person, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const refused = yield* Effect.flip(asks(person, session, { ask: "nonsense" }))
        expect(refused).toMatchObject({ _tag: "LookupRefused", reason: "badRequest" })
        expect(seen).toHaveLength(0)
      }),
    )
  })

  it("gives the block's failure as it said it, for the person to read", async () => {
    await withLookups(SIGNED, ({ person, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const failed = yield* Effect.flip(asks(person, session, { ask: "fail" }))
        expect(failed).toEqual(new LookupFailed({ message: "GitHub said 403: no access." }))
      }),
    )
  })

  it("says only that a block failed unexpectedly when it dies, and never what it died saying, which may hold the token, to the person or the log", async () => {
    const logged: Array<string> = []
    const capture = Logger.make<unknown, void>(({ message }) => {
      logged.push(Array.isArray(message) ? message.join(" ") : String(message))
    })
    await withLookups(SIGNED, ({ person, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const failed = yield* Effect.flip(asks(person, session, { ask: "die" }))
        expect(failed).toBeInstanceOf(LookupFailed)
        expect(JSON.stringify(failed)).not.toContain(TOKEN)
        expect(failed instanceof LookupFailed && failed.message).toContain("find")
      }).pipe(Effect.provide(Logger.layer([capture]))),
    )
    // The log tells the block's author it died, and holds no token.
    expect(logged.some((line) => line.includes("find failed to answer a lookup"))).toBe(true)
    expect(logged.join("\n")).not.toContain(TOKEN)
  })

  it("stops a lookup that takes over the time limit, with a refusal that names it", async () => {
    await withLookups(
      SIGNED,
      ({ person, session, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          const fiber = yield* Effect.forkChild(Effect.flip(asks(person, session, { ask: "hang" })))
          yield* Effect.yieldNow
          // A minute, to the millisecond: a lookup still going a millisecond before is not stopped.
          yield* TestClock.adjust(59_999)
          expect(fiber.pollUnsafe()).toBeUndefined()
          yield* TestClock.adjust(1)
          expect(yield* Fiber.join(fiber)).toMatchObject({
            _tag: "LookupRefused",
            reason: "tookTooLong",
          })
        }),
      { testClock: true },
    )
  })

  it("sends a reply of 524288 characters as JSON, and does not send one of a character more", async () => {
    await withLookups(SIGNED, ({ person, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const atLimit = yield* asks(person, session, { ask: "sized", chars: 524_288 })
        expect(JSON.stringify(atLimit).length).toBe(524_288)
        const refused = yield* Effect.flip(asks(person, session, { ask: "sized", chars: 524_289 }))
        expect(refused).toMatchObject({ _tag: "LookupRefused", reason: "tooLarge" })
        expect(yield* asks(person, session, { ask: "echo" })).toEqual({
          said: "github at github.com",
        })
      }),
    )
  })

  it("takes a request of 4096 characters as JSON at the protocol, and refuses one of a character more, before any block sees it", () => {
    const payload = Schema.toCodecJson(Lookup.payloadSchema)
    // `{"ask":"…"}` is 10 characters round the text.
    const request = (chars: number) => ({
      session: "s1",
      block: "find",
      request: { ask: "x".repeat(chars - 10) },
    })
    expect(JSON.stringify(request(4_096).request).length).toBe(4_096)
    expect(() => Schema.decodeUnknownSync(payload)(request(4_096))).not.toThrow()
    expect(() => Schema.decodeUnknownSync(payload)(request(4_097))).toThrow(/4096/)
  })

  /** Starts a lookup for each of `names`, each held until its gate is opened, and lets them all start. */
  const holding = (person: EngineClient, session: SessionId, names: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const open = yield* Effect.forEach(names, (gate) =>
        Effect.gen(function* () {
          gates.set(gate, yield* Deferred.make<void>())
          return yield* Effect.forkChild(asks(person, session, { ask: "wait", gate }))
        }),
      )
      for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
      return open
    })

  it("answers at most 4 lookups of a session at once, refusing the next as busy, and answers again once one ends", async () => {
    await withLookups(SIGNED, ({ person, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const open = yield* holding(person, session, ["g0", "g1", "g2", "g3"])
        const busy = yield* Effect.flip(asks(person, session, { ask: "echo" }))
        expect(busy).toMatchObject({ _tag: "LookupRefused", reason: "busy" })
        const first = gates.get("g0")
        if (first !== undefined) yield* Deferred.succeed(first, undefined)
        expect(yield* Fiber.join(open[0] as (typeof open)[number])).toEqual({ said: "g0" })
        expect(yield* asks(person, session, { ask: "echo" })).toEqual({
          said: "github at github.com",
        })
        for (const gate of gates.values()) yield* Deferred.succeed(gate, undefined)
        yield* Effect.forEach(open, Fiber.join)
      }),
    )
  })

  it("stops the block's work when the client interrupts the call, as a person typing another search does", async () => {
    await withLookups(SIGNED, ({ person, session, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const fiber = yield* Effect.forkChild(asks(person, session, { ask: "hang" }))
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        yield* Fiber.interrupt(fiber)
        expect(stopped).toEqual(["hang"])
        // The interrupted lookup frees its place: four more are under way at once, none refused as busy.
        const open = yield* holding(person, session, ["h0", "h1", "h2", "h3"])
        for (const gate of gates.values()) yield* Deferred.succeed(gate, undefined)
        expect(yield* Effect.forEach(open, Fiber.join)).toEqual([
          { said: "h0" },
          { said: "h1" },
          { said: "h2" },
          { said: "h3" },
        ])
      }),
    )
  })
})
