import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { runOnQuickClock } from "../test-utils/quickClock.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { sameOrNew } from "../test-utils/sameOrNew.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller, LIMITS, type Origin, type SessionId } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const SECRET = "s3cret"
const blockId = Schema.decodeSync(BlockId)
const CFG = blockId("cfg")

const as =
  (origin: Origin) =>
  <A, E, R>(command: Effect.Effect<A, E, R>) =>
    Effect.provideService(command, Caller, { origin })
const asAgent = as("agent")

const form = (open: string, fields: ReadonlyArray<string>) =>
  [open, "```yaml", ...fields, "```", "</Form>"].join("\n")

const TOKEN = ["- name: Token", "  type: string", '  default: ""', "  sensitive: true"]
const LABEL = ["- name: Label", "  type: string", '  default: "{{ .Token | upper }}"']
const OTHER = ["- name: Other", "  type: string", '  default: ""']

const inEngine = <A>(
  runbook: string,
  program: (
    engine: Engine["Service"],
    session: SessionId,
    renders: () => number,
  ) => Effect.Effect<A, unknown, Engine | Caller>,
): Promise<A> => {
  let renders = 0
  const renderer = Layer.succeed(BoilerplateRenderer, {
    renderFileStrict: () => Effect.die("renderFileStrict"),
    renderPreview: (_template: string, variables: Record<string, unknown>) =>
      Effect.sync(() => {
        renders += 1
        const text = String(variables["Token"]).toUpperCase()
        return { text, length: text.length }
      }),
    renderTemplate: () => Effect.die("renderTemplate"),
  })
  return runOnQuickClock(
    Effect.gen(function* () {
      const engine = yield* Engine
      const result = yield* engine.openSession({ path: RUNBOOK })
      if (result._tag !== "Opened") return yield* Effect.die(result.errors)
      const { session, trust } = result.session
      yield* engine.trustSession({ session, hash: trust.hash })
      return yield* program(engine, session, () => renders)
    }).pipe(
      Effect.provide(
        Engine.layer({
          registry: TOY_REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: false })),
      Effect.provide(testSessionStore({})),
      Effect.provide(makeTestGitClient()),
      Effect.provide(renderer),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }))),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )
}

const settled = Effect.sleep("200 millis")

const eventsAfter = (engine: Engine["Service"], session: SessionId, after: number | undefined) =>
  Effect.map(
    asAgent(
      engine.readEvents({ session, timeoutMillis: 0, ...(after === undefined ? {} : { after }) }),
    ),
    ({ events }) => events.map(({ event }) => event),
  )

type AgentSet = Pick<Parameters<Engine["Service"]["setValues"]>[0], "values" | "parts">

/** `seen` with each `guess` in it as `<G>`: a field that is not sensitive shows the agent what it set. */
const masked = (seen: unknown, guess: string): unknown =>
  JSON.parse(JSON.stringify(seen).split(JSON.stringify(guess).slice(1, -1)).join("<G>"))

const seenAfterSet = (
  runbook: string,
  forms: ReadonlyArray<string>,
  set: AgentSet,
  guess: string,
) =>
  inEngine(runbook, (engine, session, renders) =>
    Effect.gen(function* () {
      yield* engine.setValues({ session, block: CFG, values: { Token: SECRET } })
      for (const name of forms) yield* engine.runBlock({ session, block: blockId(name) })
      yield* settled
      const before = yield* asAgent(engine.getSession({ session }))
      const rendersBefore = renders()
      const answer = yield* asAgent(engine.setValues({ session, block: CFG, ...set }))
      yield* settled
      const seen = sameOrNew(before, {
        answer,
        events: yield* eventsAfter(engine, session, before.sequence),
        view: yield* asAgent(engine.getSession({ session })),
      })
      return { renders: renders() - rendersBefore, seen: masked(seen, guess) }
    }),
  )

const seenAfter = (runbook: string, forms: ReadonlyArray<string>, guess: string) =>
  seenAfterSet(runbook, forms, { values: { Token: guess } }, guess)

describe("an agent that sets a guess in a sensitive field learns nothing of whether it was the value", () => {
  it("from a form that reads the field", async () => {
    const runbook = [
      form('<Form id="cfg">', TOKEN),
      form('<Form id="next" inputsId="cfg">', [
        "- name: Copy",
        "  type: string",
        '  default: "{{ .Token }}"',
      ]),
    ].join("\n\n")
    expect(await seenAfter(runbook, ["cfg", "next"], SECRET)).toEqual(
      await seenAfter(runbook, ["cfg", "next"], "guess"),
    )
  })

  it("from a field the renderer fills from it, whose earlier renders it may not reuse", async () => {
    const runbook = form('<Form id="cfg">', [...TOKEN, ...LABEL])
    const equal = await seenAfter(runbook, ["cfg"], SECRET)
    expect(equal).toEqual(await seenAfter(runbook, ["cfg"], "guess"))
    expect(equal.renders).toBeGreaterThan(0)
  })

  it("from a field that held what the renderer made of it, set to that, which another field reads with it", async () => {
    const runbook = form('<Form id="cfg">', [
      ...TOKEN,
      "- name: L",
      "  type: string",
      '  default: "{{ .Token | upper }}"',
      "- name: Both",
      "  type: string",
      '  default: "{{ .L | lower }}{{ .Token | upper }}"',
    ])
    const seen = (guess: string) => seenAfterSet(runbook, ["cfg"], { values: { L: guess } }, guess)
    const equal = await seen(SECRET.toUpperCase())
    expect(equal).toEqual(await seen("GUESS"))
    expect(equal.renders).toBeGreaterThan(0)
  })

  it.each([
    ["alone", form('<Form id="cfg">', TOKEN)],
    ["read by a field the renderer fills", form('<Form id="cfg">', [...TOKEN, ...LABEL])],
  ])(
    "from what a person enters over the guess, the guess or another value, in a field %s",
    async (_, runbook) => {
      const seenOnce = (entered: string) =>
        inEngine(runbook, (engine, session) =>
          Effect.gen(function* () {
            yield* asAgent(engine.setValues({ session, block: CFG, values: { Token: "guess" } }))
            yield* settled
            const before = yield* asAgent(engine.getSession({ session }))
            yield* engine.setValues({ session, block: CFG, values: { Token: entered } })
            yield* settled
            const events = yield* eventsAfter(engine, session, before.sequence)
            const view = yield* asAgent(engine.getSession({ session }))
            const next = yield* asAgent(
              engine.setValues({ session, block: CFG, values: { Token: "another guess" } }),
            )
            return sameOrNew(before, { events, view, next })
          }),
        )
      expect(await seenOnce("guess")).toEqual(await seenOnce(SECRET))
    },
  )
})

describe("an agent that plants a guess in a part that reads a sensitive field", () => {
  it("learns nothing of whether the person's part over it is the guess", async () => {
    const runbook = form('<Form id="cfg">', [
      ...TOKEN,
      "- name: Link",
      "  type: string",
      '  default: "{{ .Token }}-link"',
    ])
    const part = (value: string) => ({ Link: [{ key: "inputs.Token", value }] })
    const seenOnce = (entered: string) =>
      inEngine(runbook, (engine, session) =>
        Effect.gen(function* () {
          const planted = yield* asAgent(
            engine.setValues({ session, block: CFG, values: {}, parts: part("guess") }),
          )
          yield* settled
          const before = yield* asAgent(engine.getSession({ session }))
          const person = yield* engine.setValues({
            session,
            block: CFG,
            values: {},
            parts: part(entered),
          })
          yield* settled
          const events = yield* eventsAfter(engine, session, before.sequence)
          const view = yield* asAgent(engine.getSession({ session }))
          const next = yield* asAgent(
            engine.setValues({ session, block: CFG, values: {}, parts: part("another guess") }),
          )
          return {
            taken: [planted.rejected, person.rejected],
            seen: sameOrNew(before, { events, view, next }),
          }
        }),
      )
    const equal = await seenOnce("guess")
    expect(equal.taken).toEqual([{}, {}])
    expect(equal).toEqual(await seenOnce(SECRET))
  })

  it("learns nothing of whether its guess was the value from a field that reads the part's field and the sensitive one", async () => {
    const runbook = form('<Form id="cfg">', [
      ...TOKEN,
      "- name: Link",
      "  type: string",
      '  default: "{{ .Token }}-link"',
      "- name: Both",
      "  type: string",
      '  default: "{{ .Link | lower }}{{ .Token | upper }}"',
    ])
    const seen = (guess: string) =>
      seenAfterSet(
        runbook,
        ["cfg"],
        { values: {}, parts: { Link: [{ key: "inputs.Token", value: guess }] } },
        guess,
      )
    const equal = await seen(SECRET)
    expect(equal).toEqual(await seen("guess"))
    expect(equal.renders).toBeGreaterThan(0)
  })
})

describe("an agent's set at the edge of what a form's values may hold", () => {
  it("is answered alike whether its guess is a sensitive field's default or not", async () => {
    const runbook = form('<Form id="cfg">', [
      "- name: Token",
      "  type: string",
      '  default: "hunter2"',
      "  sensitive: true",
      ...OTHER,
    ])
    const seenOnce = (guess: string, pad: number) =>
      inEngine(runbook, (engine, session) =>
        Effect.gen(function* () {
          const before = yield* asAgent(engine.getSession({ session }))
          const answer = yield* asAgent(
            engine.setValues({
              session,
              block: CFG,
              values: { Token: guess, Other: "x".repeat(pad) },
            }),
          )
          yield* settled
          const events = yield* eventsAfter(engine, session, before.sequence)
          const view = yield* asAgent(engine.getSession({ session }))
          return { answer, seen: sameOrNew(before, { answer, events, view }) }
        }),
      )
    const over = await seenOnce("hunter3", LIMITS.maxValuesChars)
    const count = Object.values(over.answer.rejected)
      .map((reason) => /would come to (\d+) characters/u.exec(reason)?.[1])
      .find((chars) => chars !== undefined)
    expect(count).toBeDefined()
    const fits = LIMITS.maxValuesChars - (Number(count) - LIMITS.maxValuesChars)
    for (const [pad, rejected] of [
      [fits, []],
      [fits + 1, ["Other", "Token"]],
    ] as const) {
      const other = await seenOnce("hunter3", pad)
      expect(Object.keys(other.answer.rejected).sort()).toEqual([...rejected])
      expect((await seenOnce("hunter2", pad)).seen).toEqual(other.seen)
    }
  })
})

describe("a set to a field that is not sensitive, in a form with one that is", () => {
  it.each(["person", "agent"] as const)(
    "by a %s renders no field that reads the secret again, and blocks no task that reads the form",
    async (origin) => {
      const runbook = [
        form('<Form id="cfg">', [...TOKEN, ...OTHER, ...LABEL]),
        '<Run id="t" command="t" inputsId="cfg" />',
      ].join("\n\n")
      const seen = await inEngine(runbook, (engine, session, renders) =>
        Effect.gen(function* () {
          yield* engine.setValues({ session, block: CFG, values: { Token: SECRET } })
          yield* engine.runBlock({ session, block: CFG })
          yield* settled
          const rendered = renders()
          const after = (yield* engine.getSession({ session })).sequence
          const answer = yield* as(origin)(
            engine.setValues({ session, block: CFG, values: { Other: "x" } }),
          )
          yield* settled
          const events = yield* eventsAfter(engine, session, after)
          return {
            renderedFirst: rendered > 0,
            rendersAfter: renders() - rendered,
            rendering: answer.rendering ?? [],
            events: events.map((event) => event._tag),
          }
        }),
      )
      expect(seen).toEqual({
        renderedFirst: true,
        rendersAfter: 0,
        rendering: [],
        events: ["FieldsChanged", "OutputsPublished"],
      })
    },
  )
})
