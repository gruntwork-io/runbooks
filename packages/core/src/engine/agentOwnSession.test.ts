import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Schema, Stream } from "effect"
import { BlockId, defineTask, type TaskError, type TaskEvent } from "@runbooks/blocks-core/contract"
import type { CredentialAction } from "../credential/lifecycle.ts"
import { cloudFoundOnce, testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask, statusOf } from "../test-utils/views.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { Engine } from "./engine.ts"
import { Caller, type Origin, type SettingsChange, shownSession } from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

type Script = Stream.Stream<TaskEvent<string>, TaskError>

const FORM = ['<Form id="form">', "```yaml", "- name: region", "  type: string", "```", "</Form>"]
const TEXT = [
  FORM.join("\n"),
  '<Run id="job" command="job" outputs={["url"]} />',
  '<Asks id="asks" command="job" />',
  '<Run id="late" command="job" showWhenBlock={{ id: "asks", status: "success" }} />',
  '<CloudLogin id="cloud" />',
].join("\n\n")
const DONE = { _tag: "Done", outcome: "success" } as const
const GO = { choice: "go", subject: "/work/infra" }

const registryOf = (job: Script) => {
  const run = defineTask({
    ...TOY_REGISTRY.Run,
    outputs: (p) => Object.fromEntries((p.outputs ?? []).map((key) => [key, { sensitive: false }])),
    run: () => job,
  })
  return {
    ...TOY_REGISTRY,
    Run: run,
    Asks: defineTask({
      ...run,
      name: "Asks",
      question: {
        choices: [{ key: "go", label: "Go", does: "It goes." }],
        ask: () =>
          Effect.succeedSome({
            subject: GO.subject,
            heading: "There",
            message: "Use it?",
            choices: ["go"] as const,
          }),
      },
    }),
  }
}

const as =
  (origin: Origin) =>
  <A, E, R>(command: Effect.Effect<A, E, R>) =>
    Effect.provideService(command, Caller, { origin })
const person = as("person")
const agent = as("agent")

const openedBy = (origin: Origin) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const opened = yield* as(origin)(engine.openSession({ path: RUNBOOK }))
    if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
    const { session: id, trust } = opened.session
    const at = (block: string) => ({ session: id, block: blockId(block) })
    return {
      id,
      trust,
      remember: engine.trustSession({ session: id, hash: trust.hash, remember: true }),
      set: (region: string) => engine.setValues({ ...at("form"), values: { region } }),
      run: (block: string) => engine.runBlock(at(block)),
      answer: (block: string) => engine.runBlock({ ...at(block), answer: GO }),
      act: (action: CredentialAction) => engine.actOnCredential({ ...at("cloud"), action }),
      cancel: (block: string) => engine.cancelBlock(at(block)),
      reset: (block: string) => engine.resetBlock(at(block)),
      mark: (block: string) => engine.markDone({ ...at(block), done: true }),
      wait: (block: string) => engine.waitForBlock({ ...at(block), timeoutMillis: 5000 }),
      block: (block: string) => engine.getBlock(at(block)),
      actions: Effect.map(engine.getSession({ session: id }), ({ blocks }) =>
        Object.fromEntries(blocks.map(({ block, actions }) => [block, actions])),
      ),
      requests: Effect.map(engine.readEvents({ session: id, timeoutMillis: 0 }), (page) =>
        page.events.filter(({ event }) => event._tag === "ApprovalRequested"),
      ),
      close: engine.closeSession({ session: id }),
    }
  })

const change = (settings: SettingsChange) =>
  Effect.flatMap(SettingsStore, (store) => store.change(settings))

const withEngine = <A, E>(
  job: Script,
  use: Effect.Effect<A, E, Engine | Caller | SettingsStore>,
): Promise<A> => {
  const found = Deferred.makeUnsafe<void>()
  Deferred.doneUnsafe(found, Effect.void)
  return Effect.runPromise(
    use.pipe(
      Effect.provide(
        Engine.layer({
          registry: registryOf(job),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: { CLOUD_TOKEN: "tok" },
        }),
      ),
      Effect.provide(testCredentialProviders({ cloud: cloudFoundOnce(found) }, [])),
      Effect.provide(testSettingsStore({ agentAccess: true })),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: TEXT }, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )
}

/** The person ran job, submitted form, marked late and trusted the runbook until it changes, in a session closed since. */
const left = Effect.gen(function* () {
  const mine = yield* openedBy("person")
  yield* mine.remember
  yield* mine.set("eu-west-1")
  yield* mine.run("form")
  yield* mine.run("job")
  yield* mine.wait("job")
  yield* mine.mark("late")
  yield* mine.close
})

const refused = (answer: unknown) => {
  expect(answer).toEqual({
    _tag: "Refused",
    reason: { _tag: "OpenedByAgent", message: expect.any(String) },
  })
  return (answer as { reason: { message: string } }).reason.message
}

const SIGN_IN: CredentialAction = { _tag: "SignIn", method: "sso", fields: {} }

describe("a session an agent opened, while the person is asked before an agent runs a block", () => {
  it("refuses at once each request the person would have to approve, says to open the runbook in the window, and holds none", async () => {
    await withEngine(
      Stream.empty,
      Effect.gen(function* () {
        yield* left
        const own = yield* openedBy("agent")
        expect(own.trust).toMatchObject({ trusted: true, remembered: true })
        const said = [
          yield* agent(own.run("job")),
          yield* agent(own.run("asks")),
          yield* agent(own.answer("asks")),
          yield* agent(own.run("late")),
          yield* agent(own.act(SIGN_IN)),
          yield* agent(own.reset("job")),
          yield* agent(own.reset("form")),
          yield* agent(own.reset("late")),
        ].map(refused)
        expect(new Set(said).size).toBe(1)
        expect(said[0]).toMatch(/Close this session, ask them to open the runbook in the window/)
        expect(yield* own.requests).toEqual([])
        expect(asTask(yield* own.block("asks"))).not.toHaveProperty("question")
        expect(statusOf(yield* own.block("job"))).toEqual(DONE)
      }),
    )
  })

  it("says so of a runbook nobody trusts there too, since the person can't trust it where the window doesn't show it", async () => {
    await withEngine(
      Stream.empty,
      Effect.gen(function* () {
        const own = yield* openedBy("agent")
        expect(own.trust.trusted).toBe(false)
        refused(yield* agent(own.run("job")))
        refused(yield* agent(own.act(SIGN_IN)))
      }),
    )
  })

  it("does at once what never waits: values, a form's submit, and a sign-in's Decline and CheckAgain", async () => {
    await withEngine(
      Stream.empty,
      Effect.gen(function* () {
        yield* left
        const own = yield* openedBy("agent")
        yield* agent(own.set("us-east-1"))
        expect(yield* agent(own.run("form"))).toEqual({ _tag: "Submitted" })
        expect(asForm(yield* own.block("form")).status).toEqual(DONE)
        yield* settle
        expect(asCredential(yield* own.block("cloud")).credential?._tag).toBe("Found")
        expect(yield* agent(own.act({ _tag: "Decline" }))).toEqual({ _tag: "Accepted" })
        expect(yield* agent(own.act({ _tag: "CheckAgain" }))).toEqual({ _tag: "Accepted" })
        expect((yield* own.actions)["job"]).toEqual(["run", "reset"])
      }),
    )
  })

  it("runs a block at once when the setting is off, and refuses the next when it is on again, but still stops and resets the agent's own run", async () => {
    const taken = Deferred.makeUnsafe<void>()
    await withEngine(
      Stream.fromEffectDrain(Effect.andThen(Deferred.succeed(taken, undefined), Effect.never)),
      Effect.gen(function* () {
        const mine = yield* openedBy("person")
        yield* mine.remember
        yield* mine.close
        const own = yield* openedBy("agent")
        refused(yield* agent(own.run("job")))
        yield* change({ confirmAgentRuns: false })
        expect((yield* agent(own.run("job")))._tag).toBe("Started")
        expect((yield* agent(own.run("asks")))._tag).toBe("Asked")
        yield* Deferred.await(taken)
        yield* change({ confirmAgentRuns: true })
        expect(statusOf(yield* own.block("job"))).toEqual({ _tag: "Running" })
        refused(yield* agent(own.answer("asks")))
        expect(yield* agent(own.cancel("asks"))).toBe("cancelled")
        expect(yield* agent(own.cancel("job"))).toBe("cancelled")
        expect(yield* agent(own.reset("job"))).toBe("reset")
        refused(yield* agent(own.run("job")))
      }),
    )
  })

  it("leaves what it holds to the session the person then opens, once the agent closed it", async () => {
    await withEngine(
      Stream.empty,
      Effect.gen(function* () {
        yield* left
        const own = yield* openedBy("agent")
        yield* agent(own.set("ap-south-1"))
        yield* agent(own.close)
        const theirs = yield* openedBy("person")
        const engine = yield* Engine
        expect(shownSession(yield* engine.listSessions)?.session).toBe(theirs.id)
        expect(asForm(yield* theirs.block("form")).fields?.map(({ value }) => value)).toEqual([
          { _tag: "Shown", value: "ap-south-1" },
        ])
        expect(statusOf(yield* theirs.block("job"))).toEqual(DONE)
        expect((yield* agent(theirs.run("job")))._tag).toBe("AwaitingApproval")
        expect(yield* theirs.requests).toHaveLength(1)
      }),
    )
  })
})

describe("a session the person opened", () => {
  it("still asks the person for an agent's run", async () => {
    await withEngine(
      Stream.empty,
      Effect.gen(function* () {
        const mine = yield* person(openedBy("person"))
        yield* mine.remember
        expect((yield* agent(mine.run("job")))._tag).toBe("AwaitingApproval")
      }),
    )
  })
})
