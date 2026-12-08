/**
 * A form's templates the fill does not render, through the engine: the
 * session asks the boilerplate renderer (`renderValue`), keeps what it
 * made, and answers a SetValues once its renders have ended. The renderer
 * here is a stand-in that gives each template's length, opened and shut
 * by the test; the app's engine tests render with the real one.
 */
import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Latch, Layer, Option, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { RenderError } from "../errors/index.ts"
import { MAX_LIST_ITEMS } from "../document/markdownWork.ts"
import type { RenderBounds, RenderedText } from "../services/WasmRuntime.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { SettingsStore } from "./settings.ts"
import {
  type BlockView,
  Caller,
  type EventEnvelope,
  LIMITS,
  type SessionId,
  type SettingsChange,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const CONFIG = Schema.decodeSync(BlockId)("config")

/** The fields of `view`, which the test made a form's or a task's with a form of its own. */
const fieldsOf = (view: BlockView) => {
  if (view.class === "form" || view.class === "task") return view.fields
  throw new Error(`Expected ${view.block} to have fields, not to be a ${view.class} block.`)
}

/**
 * A form of a Name, "web" by default, a Count, a whole number, a Label
 * whose default calls a function, and Items, a list; `say` reads the
 * Label.
 */
const FORM = [
  '<Form id="config">',
  "```yaml",
  "- name: Name",
  "  type: string",
  "  default: web",
  "- name: Count",
  "  type: int",
  "- name: Label",
  "  type: string",
  '  default: "{{ .Name | upper }}"',
  "- name: Items",
  "  type: list",
  "```",
  "</Form>",
  "",
  '<Run id="say" inputsId="config" env={{ LABEL: "{{ .inputs.Label }}" }} />',
].join("\n")
const SAY = Schema.decodeSync(BlockId)("say")

/** Each render the session asked for: its template, variables and bounds. */
interface Call {
  readonly template: string
  readonly variables: Readonly<Record<string, unknown>>
  readonly bounds: RenderBounds
}

/** What the stand-in renderer gives for a template, once the test lets it answer. */
type Answer = (call: Call) => Effect.Effect<RenderedText, RenderError>

/** The Name it reads, upper case, as `{{ .Name | upper }}` does. */
const UPPER_NAME: Answer = ({ variables }) => {
  const text = String(variables["Name"]).toUpperCase()
  return Effect.succeed({ text, length: text.length })
}

/**
 * A task that reads a form (`inputsId`) and whose question offers `delete`
 * to the person only, as GitClone's Delete & Clone. It runs nothing.
 */
const Wipe = defineTask({
  name: "Wipe",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files"],
  outputs: () => ({}),
  question: {
    choices: [{ key: "delete", label: "Delete", personOnly: true, destructive: true }],
    ask: () => Effect.succeed(Option.none()),
  },
  run: () => Stream.empty,
  instruction: () => [],
})

/**
 * Runs `program` against an engine over `runbook`, `FORM` unless given,
 * whose renderer waits for `open` before it answers (`answer`, the Name
 * upper case unless given), each call noted in `calls`, with `settings`.
 * Its blocks are the toy ones and `Wipe`.
 */
const withRenderer = <A, E>(
  program: (tools: {
    readonly calls: ReadonlyArray<Call>
    readonly open: Effect.Effect<void>
  }) => Effect.Effect<A, E, Engine | Caller | SettingsStore | FileSystem>,
  {
    answer = UPPER_NAME,
    runbook = FORM,
    settings = {},
  }: { answer?: Answer; runbook?: string; settings?: SettingsChange } = {},
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const calls: Call[] = []
      const gate = yield* Deferred.make<void>()
      const renderer = Layer.succeed(BoilerplateRenderer, {
        renderFile: () => Effect.die("a value renders within its bounds"),
        renderFileStrict: () => Effect.die("a value renders within its bounds"),
        renderPreview: (template, variables, bounds) =>
          Effect.gen(function* () {
            calls.push({ template, variables, bounds })
            yield* Deferred.await(gate)
            return yield* answer({ template, variables, bounds })
          }),
        renderTemplate: () => Effect.die("a value renders no folder"),
      })
      return yield* program({ calls, open: Effect.asVoid(Deferred.succeed(gate, undefined)) }).pipe(
        Effect.provide(
          Engine.layer({
            registry: { ...TOY_REGISTRY, Wipe },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore(settings)),
        Effect.provide(testSessionStore({})),
        Effect.provide(makeTestGitClient()),
        Effect.provide(renderer),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }))),
        Effect.provideService(Caller, { origin: "person" }),
      )
    }),
  )

/** Opens `FORM`, untrusted. */
const open = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.session.session
})

/**
 * Waits until no field of `CONFIG` waits for the renderer, a second at
 * most: a SetValues waits only for the renders of the fields it enters.
 */
const configRendered = (session: SessionId) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    for (let tries = 0; tries < 200; tries++) {
      const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
      const rendering = fields?.some((field) =>
        field.parts?.some(({ value }) =>
          value.some((part) => part._tag === "Part" && part.state._tag === "Rendering"),
        ),
      )
      if (rendering !== true) return
      yield* Effect.sleep("5 millis")
    }
  })

describe("a value typed with a template only the renderer renders", () => {
  it("is rendered before the session is trusted, within a preview's time and a value's most characters", async () => {
    const asked = await withRenderer(({ calls, open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        yield* let_
        yield* engine.setValues({
          session,
          block: CONFIG,
          values: { Count: "{{ .Name | upper }}" },
        })
        return calls
      }),
    )
    expect(asked).toEqual([
      // One render serves the Label's default and the Count typed with the same template.
      {
        template: "{{ .Name | upper }}",
        variables: { Name: "web", inputs: { Name: "web" }, outputs: {} },
        bounds: {
          timeLimitMillis: LIMITS.previewTimeLimitMillis,
          maxChars: LIMITS.maxValuesChars + 1,
        },
      },
    ])
  })

  it("holds SetValues until its render ends, which answers with the error of what it came to", async () => {
    const seen = await withRenderer(({ open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const setting = yield* Effect.forkChild(
          engine.setValues({ session, block: CONFIG, values: { Count: "{{ .Name | upper }}" } }),
        )
        yield* Effect.sleep("50 millis")
        const answeredEarly = setting.pollUnsafe() !== undefined
        yield* let_
        const result = yield* Fiber.join(setting)
        const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
        return {
          answeredEarly,
          errors: result.errors,
          resolved: fields?.find((field) => field.name === "Count")?.resolvedValue,
        }
      }),
    )
    expect(seen).toEqual({
      answeredEarly: false,
      errors: { Count: "Expected a whole number." },
      resolved: { _tag: "Shown", value: "WEB" },
    })
  })

  it("is rendered once for what it reads, and read again from what the session kept", async () => {
    const names = await withRenderer(({ calls, open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        yield* let_
        const set = (values: Record<string, string>) =>
          engine.setValues({ session, block: CONFIG, values })
        yield* set({ Count: "{{ .Name | upper }}" })
        yield* set({ Name: "api" })
        yield* set({ Name: "web" })
        return calls.map(({ variables }) => variables["Name"])
      }),
    )
    expect(names).toEqual(["web", "api"])
  })
})

describe("a function in a default", () => {
  it("renders at open, and a run asked for meanwhile waits for it, not refused", async () => {
    const seen = await withRenderer(({ open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const opened = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: opened.trust.hash })
        const running = yield* Effect.forkChild(
          Effect.andThen(
            engine.runBlock({ session, block: CONFIG }),
            engine.runBlock({ session, block: SAY }),
          ),
        )
        yield* Effect.sleep("50 millis")
        const answeredEarly = running.pollUnsafe() !== undefined
        yield* let_
        const ran = yield* Fiber.join(running)
        const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
        return {
          answeredEarly,
          ran: ran._tag,
          label: fields?.find((field) => field.name === "Label")?.resolvedValue,
        }
      }),
    )
    expect(seen).toEqual({
      answeredEarly: false,
      ran: "Started",
      label: { _tag: "Shown", value: "WEB" },
    })
  })
})

/** `R(<template's code>)`, at once, as a render that took `millis`; past its bounds' time, stopped there. */
const timed =
  (millis: number): Answer =>
  ({ template, bounds }) => {
    if (millis > bounds.timeLimitMillis)
      return Effect.fail(
        new RenderError({
          message: "stopped",
          tookTooLong: true,
          millis: bounds.timeLimitMillis,
        }),
      )
    const text = `R(${template.replaceAll(/[{}]/g, "").trim()})`
    return Effect.succeed({ text, length: text.length, millis })
  }

/** The templates of Items' renders the session asked for, in order. */
const itemCalls = (calls: ReadonlyArray<Call>) =>
  calls.filter(({ template }) => template.startsWith("{{ add"))

describe("a form's renders", () => {
  it("refuse a value of more parts than a value may hold, at once, and render none of them", async () => {
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          const items = Array.from({ length: 2_000 }, (_, n) => `{{ add ${n} 1 }}`)
          const started = performance.now()
          const set = yield* engine.setValues({ session, block: CONFIG, values: { Items: items } })
          const took = performance.now() - started
          const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
          return {
            rejected: set.rejected,
            took,
            renders: itemCalls(calls).length,
            items: fields?.find((field) => field.name === "Items")?.value,
          }
        }),
      { answer: timed(1) },
    )
    expect(seen.rejected).toEqual({
      Items: `"Items" holds 2000 parts in {{ }}, more than the ${LIMITS.maxValues} a value may hold.`,
    })
    expect(seen.renders).toBe(0)
    expect(seen.items).toBeUndefined()
    expect(seen.took).toBeLessThan(2_000)
  })

  it("take the time one render has between them, each what the ones before left, and have it again once a value moves", async () => {
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          const items = (tag: string) =>
            Array.from({ length: 5 }, (_, n) => `{{ add ${n} 1 }}${tag}`)
          const resolved = Effect.map(engine.getBlock({ session, block: CONFIG }), (view) => {
            const field = fieldsOf(view)?.find(({ name }) => name === "Items")
            return {
              resolved: field?.resolvedValue,
              error: field?.error,
              states: field?.parts?.map(
                ({ value }) => value.find((part) => part._tag === "Part")?.state._tag,
              ),
            }
          })
          // Label's render, at open, ends first.
          yield* configRendered(session)
          yield* engine.setValues({ session, block: CONFIG, values: { Items: items("a") } })
          const first = yield* resolved
          const firstLimits = itemCalls(calls).map(({ bounds }) => bounds.timeLimitMillis)
          const limits = (from: number) =>
            itemCalls(calls)
              .slice(from)
              .map(({ bounds }) => bounds.timeLimitMillis)
          yield* engine.setValues({ session, block: CONFIG, values: { Items: items("b") } })
          const again = limits(firstLimits.length)
          // The first list again: what rendered is kept, and what the time ran out for renders now.
          yield* engine.setValues({ session, block: CONFIG, values: { Items: items("a") } })
          const third = itemCalls(calls)
            .slice(firstLimits.length + again.length)
            .map(({ template, bounds }) => [template, bounds.timeLimitMillis])
          return { first, firstLimits, again, third }
        }),
      { answer: timed(700) },
    )
    const limit = LIMITS.previewTimeLimitMillis
    // 700 ms each: two render, the third is stopped at what is left, and the rest fail at once.
    expect(seen.firstLimits).toEqual([limit, limit - 700, limit - 1_400])
    // What the time ran out for is the field's error, not kept as typed as a part that can't render is.
    expect(seen.first).toEqual({
      resolved: undefined,
      error: `This field's templates took over ${limit} ms to render together. They render again when a value or an output changes, or the runbook reloads.`,
      states: ["Ready", "Ready", "Failed", "Failed", "Failed"],
    })
    expect(seen.again).toEqual([limit, limit - 700, limit - 1_400])
    expect(seen.third).toEqual([
      ["{{ add 2 1 }}a", limit],
      ["{{ add 3 1 }}a", limit - 700],
      ["{{ add 4 1 }}a", limit - 1_400],
    ])
  })

  it("are kept while the forms read them, past the most kept otherwise, so none is asked for twice", async () => {
    const lists = ["L1", "L2", "L3", "L4", "L5"]
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: Count",
      "  type: int",
      ...lists.flatMap((name) => [`- name: ${name}`, "  type: list"]),
      "```",
      "</Form>",
    ].join("\n")
    const asked = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          // 1,280 renders, more than the session keeps beyond those the forms read.
          const values = Object.fromEntries(
            lists.map((name) => [
              name,
              Array.from({ length: LIMITS.maxValues }, (_, n) => `{{ add ${n} 1 }}${name}`),
            ]),
          )
          yield* engine.setValues({ session, block: CONFIG, values })
          const first = calls.length
          yield* engine.setValues({ session, block: CONFIG, values: { Count: 3 } })
          yield* engine.setValues({ session, block: CONFIG, values: { Count: 4 } })
          return { first, after: calls.length }
        }),
      { answer: timed(0), runbook },
    )
    expect(asked).toEqual({ first: 5 * LIMITS.maxValues, after: 5 * LIMITS.maxValues })
  })

  it("put out the least recently read first: one read all along stays", async () => {
    const labels = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          // Label's render, first of all, then 1,280 others the session keeps at most 1,024 of.
          for (const round of ["a", "b", "c", "d", "e"])
            yield* engine.setValues({
              session,
              block: CONFIG,
              values: {
                Items: Array.from(
                  { length: LIMITS.maxValues },
                  (_, n) => `{{ add ${n} 1 }}${round}`,
                ),
              },
            })
          return calls.filter(({ template }) => template === "{{ .Name | upper }}").length
        }),
      { answer: timed(0) },
    )
    expect(labels).toBe(1)
  })

  it("that wait for one another end before SetValues answers", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: Name",
      "  type: string",
      "  default: web",
      ...["A", "B", "C", "D"].flatMap((name, at, all) => [
        `- name: ${name}`,
        "  type: string",
        `  default: "{{ .${at === 0 ? "Name" : all[at - 1]} | ${at % 2 === 0 ? "upper" : "lower"} }}"`,
      ]),
      "```",
      "</Form>",
    ].join("\n")
    // `{{ .X | upper }}` and `{{ .X | lower }}`, as boilerplate's functions do.
    const cases: Answer = ({ template, variables }) => {
      const [, name, how] = /^\{\{ \.(\w+) \| (upper|lower) \}\}$/.exec(template) ?? []
      const value = String(variables[name ?? ""])
      const text = how === "upper" ? value.toUpperCase() : value.toLowerCase()
      return Effect.succeed({ text, length: text.length })
    }
    const resolved = await withRenderer(
      ({ open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          yield* engine.setValues({ session, block: CONFIG, values: { Name: "Api" } })
          const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
          return fields?.flatMap((field) => (field.name === "Name" ? [] : [field.resolvedValue]))
        }),
      { answer: cases, runbook },
    )
    expect(resolved).toEqual(
      ["API", "api", "API", "api"].map((value) => ({ _tag: "Shown", value })),
    )
  })

  it("read the forms again once the renders that run end, not once for each, nor within the read that asked", async () => {
    const changesOf = (answersAtOnce: boolean) =>
      withRenderer(({ open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          // Label's render, at open, ends first.
          yield* let_
          yield* configRendered(session)
          const { sequence } = yield* engine.setValues({ session, block: CONFIG, values: {} })
          const recording = yield* Effect.forkChild(
            Stream.runCollect(
              engine.events({ session, ...(sequence === undefined ? {} : { after: sequence }) }),
            ),
          )
          const setting = engine.setValues({
            session,
            block: CONFIG,
            values: { Items: Array.from({ length: 20 }, (_, n) => `{{ add ${n} 1 }}`) },
          })
          if (answersAtOnce) yield* setting
          else {
            const set = yield* Effect.forkChild(setting)
            yield* Effect.sleep("50 millis")
            yield* Fiber.join(set)
          }
          yield* engine.closeSession({ session })
          const events = yield* Fiber.join(recording)
          return events.filter(
            ({ event }) =>
              event._tag === "FieldsChanged" &&
              event.fields.some((field) => field.name === "Items" && field.parts !== undefined),
          ).length
        }),
      )
    // The SetValues, then the step once the Items' renders end: not one for each of the twenty.
    expect(await changesOf(false)).toBe(2)
    expect(await changesOf(true)).toBe(2)
  })
})

/** A form of a Name, "web", a list an agent writes, and a value a person types after it. */
const SHARED = [
  '<Form id="config">',
  "```yaml",
  "- name: Name",
  "  type: string",
  "  default: web",
  "- name: Agent",
  "  type: list",
  "- name: Person",
  "  type: string",
  "```",
  "</Form>",
].join("\n")

/** Sends `command` as an agent, whoever the test runs as. */
const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

/** Waits until `done` holds, a second at most. */
const until = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 200 && !done(); tries++) yield* Effect.sleep("5 millis")
  })

/**
 * `{{ slow ... }}` takes all its time once `release` opens, and is stopped
 * there; `{{ late ... }}` takes 4 ms once `release` opens; `{{ took
 * <millis> ... }}` takes that long, at once; anything else takes 4 ms.
 */
const slowUntil =
  (release: Latch.Latch): Answer =>
  (call) => {
    if (call.template.startsWith("{{ slow"))
      return Effect.andThen(release.await, timed(Number.POSITIVE_INFINITY)(call))
    if (call.template.startsWith("{{ late")) return Effect.andThen(release.await, timed(4)(call))
    const took = /^\{\{ took (\d+) /.exec(call.template)?.[1]
    return timed(took === undefined ? 4 : Number(took))(call)
  }

/** What `name` of `block` came to in each `FieldsChanged` the window got, in order. */
const resolvedSeen = (events: ReadonlyArray<EventEnvelope>, block: BlockId, name: string) =>
  events.flatMap(({ event }) =>
    event._tag === "FieldsChanged" && event.block === block
      ? [event.fields.find((field) => field.name === name)?.resolvedValue]
      : [],
  )

/** Where the person types, in rounds 1, 2 and 3, and what it shows once rendered. */
interface Typing {
  readonly block: BlockId
  readonly field: string
  readonly typed: (round: number) => string
  readonly shown: (round: number) => string
}

/**
 * In each of three rounds, an agent sets `CONFIG`'s Agent to two slow
 * templates; while the first renders, the person types `typing`'s value.
 * Gives what the window showed of it then, before the slow templates
 * end, and what it came to once both SetValues answered.
 */
const whileAgentRenders = (typing: Typing, runbook: string) => {
  const release = Latch.makeUnsafe(false)
  return withRenderer(
    ({ calls, open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        yield* let_
        const events: EventEnvelope[] = []
        yield* Effect.forkChild(
          Stream.runForEach(engine.events({ session }), (envelope) =>
            Effect.sync(() => events.push(envelope)),
          ),
        )
        const rounds = []
        for (const round of [1, 2, 3]) {
          const agent = yield* Effect.forkChild(
            asAgent(
              engine.setValues({
                session,
                block: CONFIG,
                values: { Agent: [`{{ slow ${round} 1 }}`, `{{ slow ${round} 2 }}`] },
              }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === `{{ slow ${round} 1 }}`))
          const person = yield* Effect.forkChild(
            engine.setValues({
              session,
              block: typing.block,
              values: { [typing.field]: typing.typed(round) },
            }),
          )
          const seen = () => resolvedSeen(events, typing.block, typing.field)
          const shows = JSON.stringify({ _tag: "Shown", value: typing.shown(round) })
          yield* until(() => seen().some((value) => JSON.stringify(value) === shows))
          const whileSlow = seen().at(-1)
          yield* release.open
          yield* Fiber.join(agent)
          yield* Fiber.join(person)
          yield* release.close
          const fields = fieldsOf(yield* engine.getBlock({ session, block: typing.block }))
          rounds.push({
            whileSlow,
            after: fields?.find((field) => field.name === typing.field)?.resolvedValue,
          })
        }
        yield* engine.closeSession({ session })
        return rounds
      }),
    { answer: slowUntil(release), runbook },
  )
}

/** Each round's value, shown before and after the agent's slow templates end. */
const shownEachRound = (shown: (round: number) => string) =>
  [1, 2, 3].map((round) => {
    const value = { _tag: "Shown" as const, value: shown(round) }
    return { whileSlow: value, after: value }
  })

describe("a field's renders", () => {
  it("of a value a person types show while an agent keeps writing slow templates into another field of the form", async () => {
    const typing: Typing = {
      block: CONFIG,
      field: "Person",
      typed: (round) => `{{ .Name | repeat ${round} }}-k`,
      shown: (round) => `R(.Name | repeat ${round} -k)`,
    }
    expect(await whileAgentRenders(typing, SHARED)).toEqual(shownEachRound(typing.shown))
  })

  it("wait for no other form's, nor spend their time, a field of the same name too", async () => {
    // Another form, whose field has the name of the one the agent writes.
    const runbook = [
      SHARED,
      '<Form id="other">',
      "```yaml",
      "- name: Agent",
      "  type: string",
      "```",
      "</Form>",
    ].join("\n")
    const typing: Typing = {
      block: Schema.decodeSync(BlockId)("other"),
      field: "Agent",
      typed: (round) => `{{ took 4 ${round} }}`,
      shown: (round) => `R(took 4 ${round})`,
    }
    expect(await whileAgentRenders(typing, runbook)).toEqual(shownEachRound(typing.shown))
  })

  it("of a value a person types render each time, however many slow items an agent set in a field before it", async () => {
    const seen = await withRenderer(
      ({ open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          // Twelve 700 ms items: three a field's time at most.
          yield* asAgent(
            engine.setValues({
              session,
              block: CONFIG,
              values: { Agent: Array.from({ length: 12 }, (_, n) => `{{ took 700 ${n} }}`) },
            }),
          )
          const resolved = []
          for (const round of [1, 2, 3, 4, 5, 6]) {
            yield* engine.setValues({
              session,
              block: CONFIG,
              values: { Person: `{{ .Name | repeat ${round} }}-k` },
            })
            const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
            resolved.push(fields?.find((field) => field.name === "Person")?.resolvedValue)
          }
          return resolved
        }),
      { answer: slowUntil(Latch.makeUnsafe(true)), runbook: SHARED },
    )
    expect(seen).toEqual(
      [1, 2, 3, 4, 5, 6].map((round) => ({
        _tag: "Shown",
        value: `R(.Name | repeat ${round} -k)`,
      })),
    )
  })

  it("left queued for a value set again don't run, and the field's new value renders in its time", async () => {
    const release = Latch.makeUnsafe(false)
    const slow = Array.from({ length: 8 }, (_, n) => `{{ slow ${n} }}`)
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          const events: EventEnvelope[] = []
          yield* Effect.forkChild(
            Stream.runForEach(engine.events({ session }), (envelope) =>
              Effect.sync(() => events.push(envelope)),
            ),
          )
          const set = (Agent: ReadonlyArray<string>) =>
            Effect.forkChild(
              asAgent(engine.setValues({ session, block: CONFIG, values: { Agent } })),
            )
          const first = yield* set(slow)
          yield* until(() => calls.some(({ template }) => template === slow[0]))
          // Set again while the first slow item renders and seven wait their turn.
          const typed = "{{ .Name | repeat 2 }}-k"
          const again = yield* set([typed])
          yield* until(() =>
            events.some(
              ({ event }) =>
                event._tag === "FieldsChanged" &&
                JSON.stringify(event.fields.find((field) => field.name === "Agent")?.value) ===
                  JSON.stringify({ _tag: "Shown", value: [typed] }),
            ),
          )
          yield* release.open
          yield* Fiber.join(first)
          yield* Fiber.join(again)
          const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
          yield* engine.closeSession({ session })
          return {
            slowAsked: calls.flatMap(({ template }) => (slow.includes(template) ? [template] : [])),
            agent: fields?.find((field) => field.name === "Agent")?.resolvedValue,
          }
        }),
      { answer: slowUntil(release), runbook: SHARED },
    )
    expect(seen).toEqual({
      slowAsked: ["{{ slow 0 }}"],
      agent: { _tag: "Shown", value: ["R(.Name | repeat 2 -k)"] },
    })
  })

  it("still held when another value moves keep their turn, and show in one step once they end", async () => {
    const release = Latch.makeUnsafe(false)
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          const events: EventEnvelope[] = []
          yield* Effect.forkChild(
            Stream.runForEach(engine.events({ session }), (envelope) =>
              Effect.sync(() => events.push(envelope)),
            ),
          )
          const agent = yield* Effect.forkChild(
            asAgent(
              engine.setValues({
                session,
                block: CONFIG,
                values: { Agent: ["{{ slow 0 }}", "{{ took 4 1 }}"] },
              }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === "{{ slow 0 }}"))
          // The person's value moves the form while the second item waits its turn.
          const person = yield* Effect.forkChild(
            engine.setValues({ session, block: CONFIG, values: { Person: "x" } }),
          )
          yield* until(() =>
            events.some(
              ({ event }) =>
                event._tag === "FieldsChanged" &&
                event.fields.some(
                  (field) =>
                    field.name === "Person" &&
                    JSON.stringify(field.value) === JSON.stringify({ _tag: "Shown", value: "x" }),
                ),
            ),
          )
          // Each FieldsChanged of the form, from here on.
          const before = resolvedSeen(events, CONFIG, "Agent").length
          yield* release.open
          yield* Fiber.join(agent)
          yield* Fiber.join(person)
          yield* engine.closeSession({ session })
          return {
            asked: calls.filter(({ template }) => template === "{{ took 4 1 }}").length,
            steps: resolvedSeen(events, CONFIG, "Agent").length - before,
          }
        }),
      { answer: slowUntil(release), runbook: SHARED },
    )
    expect(seen).toEqual({ asked: 1, steps: 1 })
  })

  it("still running when its value moves have the field's whole time again for its new value", async () => {
    const release = Latch.makeUnsafe(false)
    const moved = ["{{ took 900 3 }}", "{{ took 900 4 }}"]
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          yield* configRendered(session)
          const events: EventEnvelope[] = []
          yield* Effect.forkChild(
            Stream.runForEach(engine.events({ session }), (envelope) =>
              Effect.sync(() => events.push(envelope)),
            ),
          )
          const set = (Agent: ReadonlyArray<string>) =>
            Effect.forkChild(
              asAgent(engine.setValues({ session, block: CONFIG, values: { Agent } })),
            )
          // 1,800 ms of the field's 2,000, then a render still running as the value moves.
          const first = yield* set(["{{ took 900 0 }}", "{{ took 900 1 }}", "{{ slow 2 }}"])
          yield* until(() => calls.some(({ template }) => template === "{{ slow 2 }}"))
          const again = yield* set(moved)
          yield* until(() =>
            events.some(
              ({ event }) =>
                event._tag === "FieldsChanged" &&
                JSON.stringify(event.fields.find((field) => field.name === "Agent")?.value) ===
                  JSON.stringify({ _tag: "Shown", value: moved }),
            ),
          )
          yield* release.open
          yield* Fiber.join(first)
          yield* Fiber.join(again)
          const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
          yield* engine.closeSession({ session })
          const agent = fields?.find((field) => field.name === "Agent")
          return { resolved: agent?.resolvedValue, error: agent?.error }
        }),
      { answer: slowUntil(release), runbook: SHARED },
    )
    expect(seen).toEqual({
      resolved: { _tag: "Shown", value: ["R(took 900 3)", "R(took 900 4)"] },
      error: undefined,
    })
  })

  it("of a form a reload keeps keep their turn: a value set after the reload renders once the render held before it ends", async () => {
    const release = Latch.makeUnsafe(false)
    const note = (text: string) => `<Note id="note">${text}</Note>`
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          const set = (Agent: ReadonlyArray<string>) =>
            Effect.forkChild(
              asAgent(engine.setValues({ session, block: CONFIG, values: { Agent } })),
            )
          const held = yield* set(["{{ slow 0 }}"])
          yield* until(() => calls.some(({ template }) => template === "{{ slow 0 }}"))
          // Only the note changes: the reload keeps the form, and the render it holds.
          yield* (yield* FileSystem).writeFile(RUNBOOK, `${SHARED}\n\n${note("After")}`)
          const reloaded = yield* engine.reloadRunbook(session, "read")
          const next = yield* set(["{{ took 4 1 }}"])
          yield* Effect.sleep("50 millis")
          const beforeRelease = calls.some(({ template }) => template === "{{ took 4 1 }}")
          yield* release.open
          yield* Fiber.join(held)
          yield* Fiber.join(next)
          const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
          yield* engine.closeSession({ session })
          return {
            reloaded,
            beforeRelease,
            resolved: fields?.find((field) => field.name === "Agent")?.resolvedValue,
          }
        }),
      { answer: slowUntil(release), runbook: `${SHARED}\n\n${note("Before")}` },
    )
    expect(seen).toEqual({
      reloaded: { _tag: "Reloaded" },
      beforeRelease: false,
      resolved: { _tag: "Shown", value: ["R(took 4 1)"] },
    })
  })

  it("of a form a reload keeps have the field's time again: a field whose time ran out renders in full once the runbook reloads, and not while a reload is refused", async () => {
    // What each render takes, as the renderer reports it: 700 ms, until the test fixes what was slow.
    let millis = 700
    const parts = Array.from({ length: 5 }, (_, n) => `{{ add ${n} 1 }}`)
    const seen = await withRenderer(
      ({ open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          // Label's render, at open, ends first.
          yield* configRendered(session)
          const items = Effect.map(engine.getBlock({ session, block: CONFIG }), (view) => {
            const field = fieldsOf(view)?.find(({ name }) => name === "Items")
            return { error: field?.error, resolved: field?.resolvedValue }
          })
          yield* engine.setValues({ session, block: CONFIG, values: { Items: parts } })
          // 700 ms, 700 ms, and the 600 ms of the field's 2,000 that are left: its time has run out.
          const before = yield* items
          millis = 1
          const files = yield* FileSystem
          // A runbook too slow to read is refused, and the session keeps what it held: the field's time too.
          yield* files.writeFile(RUNBOOK, `${FORM}\n\n${"- a\n".repeat(MAX_LIST_ITEMS + 1)}`)
          const refused = yield* engine.reloadRunbook(session, "read")
          yield* configRendered(session)
          const whileRefused = yield* items
          // Only the note changes: the reload keeps the form.
          yield* files.writeFile(RUNBOOK, `${FORM}\n\n<Note id="note">After</Note>`)
          const reloaded = yield* engine.reloadRunbook(session, "read")
          yield* configRendered(session)
          return { before, refused, whileRefused, reloaded, after: yield* items }
        }),
      { answer: (call) => timed(millis)(call) },
    )
    expect(seen.before.resolved).toBeUndefined()
    expect(seen.before.error).toContain("to render together")
    expect(seen.refused).toMatchObject({ _tag: "Invalid", errors: [{ code: "tooSlow" }] })
    expect(seen.whileRefused).toEqual(seen.before)
    expect(seen.reloaded).toEqual({ _tag: "Reloaded" })
    expect(seen.after).toEqual({
      error: undefined,
      resolved: {
        _tag: "Shown",
        value: parts.map((part) => `R(${part.replaceAll(/[{}]/g, "").trim()})`),
      },
    })
  })

  it("of a form a reload keeps spend the time the reload gives on a render still running then, which isn't asked for again: the field's renders take one limit after it", async () => {
    const release = Latch.makeUnsafe(false)
    const note = (text: string) => `<Note id="note">${text}</Note>`
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          yield* configRendered(session)
          // 1,800 ms of the field's 2,000, then a render that takes the 200 left, running at the reload, and two waiting their turn behind it.
          const set = yield* Effect.forkChild(
            asAgent(
              engine.setValues({
                session,
                block: CONFIG,
                values: {
                  Agent: [
                    "{{ took 900 0 }}",
                    "{{ took 900 1 }}",
                    "{{ slow 2 }}",
                    "{{ took 900 3 }}",
                    "{{ took 1000 4 }}",
                  ],
                },
              }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === "{{ slow 2 }}"))
          // Only the note changes: the reload keeps the form, and the renders it runs or holds.
          yield* (yield* FileSystem).writeFile(RUNBOOK, `${SHARED}\n\n${note("After")}`)
          const reloaded = yield* engine.reloadRunbook(session, "read")
          const asked = calls.length
          yield* release.open
          yield* Fiber.join(set)
          yield* configRendered(session)
          const agent = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))?.find(
            (field) => field.name === "Agent",
          )
          yield* engine.closeSession({ session })
          return {
            reloaded,
            askedAfter: calls.slice(asked).map(({ template }) => template),
            resolved: agent?.resolvedValue,
            error: agent?.error,
          }
        }),
      { answer: slowUntil(release), runbook: `${SHARED}\n\n${note("Before")}` },
    )
    // From the reload on: the 200 ms the running render took, 900, then the 900 left of 1,000.
    expect(seen.reloaded).toEqual({ _tag: "Reloaded" })
    expect(seen.askedAfter).toEqual(["{{ took 900 3 }}", "{{ took 1000 4 }}"])
    expect(seen.resolved).toBeUndefined()
    expect(seen.error).toContain("to render together")
  })

  it("that run past a render's own time are the field's error, a default's as a typed value's", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: Slow",
      "  type: string",
      '  default: "{{ took 2500 0 }}"',
      "- name: Typed",
      "  type: string",
      "```",
      "</Form>",
    ].join("\n")
    const seen = await withRenderer(
      ({ open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          yield* engine.setValues({
            session,
            block: CONFIG,
            values: { Typed: "{{ took 2500 1 }}-k" },
          })
          const fields = fieldsOf(yield* engine.getBlock({ session, block: CONFIG }))
          return fields?.map(({ name, error, resolvedValue }) => ({ name, error, resolvedValue }))
        }),
      { answer: slowUntil(Latch.makeUnsafe(true)), runbook },
    )
    const error = `A template in this field took over ${LIMITS.previewTimeLimitMillis} ms to render.`
    expect(seen).toEqual([
      { name: "Slow", error, resolvedValue: undefined },
      { name: "Typed", error, resolvedValue: undefined },
    ])
  })

  it("of a form a reload puts at another's place have their own time, not what that one's field of the same name spent", async () => {
    const formOf = (id: string, template: string) =>
      [
        `<Form id="${id}">`,
        "```yaml",
        "- name: Slow",
        "  type: string",
        `  default: "${template}"`,
        "```",
        "</Form>",
      ].join("\n")
    const seen = await withRenderer(
      ({ open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          /** Slow's error and value once its default's render ended. */
          const slow = (block: string) =>
            Effect.gen(function* () {
              for (let tries = 0; tries < 1_000; tries++) {
                const fields = fieldsOf(
                  yield* engine.getBlock({
                    session,
                    block: Schema.decodeSync(BlockId)(block),
                  }),
                )
                const field = fields?.find(({ name }) => name === "Slow")
                if (field?.error !== undefined || field?.resolvedValue !== undefined)
                  return { error: field.error, resolvedValue: field.resolvedValue }
                yield* Effect.sleep("2 millis")
              }
              return yield* Effect.die(new Error(`${block}'s Slow never rendered`))
            })
          const spent = yield* slow("config")
          yield* (yield* FileSystem).writeFile(RUNBOOK, formOf("other", "{{ took 5 1 }}"))
          const reloaded = yield* engine.reloadRunbook(session, "read")
          return { spent, reloaded, other: yield* slow("other") }
        }),
      { answer: slowUntil(Latch.makeUnsafe(true)), runbook: formOf("config", "{{ took 2500 0 }}") },
    )
    expect(seen.spent.error).toBe(
      `A template in this field took over ${LIMITS.previewTimeLimitMillis} ms to render.`,
    )
    expect(seen.reloaded).toEqual({ _tag: "Reloaded" })
    expect(seen.other).toEqual({
      error: undefined,
      resolvedValue: { _tag: "Shown", value: "R(took 5 1)" },
    })
  })
})

/** Another form, with a Name and a value a person types, and a run that reads each form. */
const OTHER_FORM = [
  '<Form id="other">',
  "```yaml",
  "- name: Name",
  "  type: string",
  "  default: api",
  "- name: Person",
  "  type: string",
  "```",
  "</Form>",
  "",
  '<Run id="say_config" inputsId="config" command="say" env={{ N: "{{ .inputs.Name }}" }} />',
  "",
  '<Run id="say_other" inputsId="other" command="say" env={{ N: "{{ .inputs.Name }}" }} />',
].join("\n")
const OTHER = Schema.decodeSync(BlockId)("other")

/** Waits until `fiber` ends, twice `LIMITS.maxRenderWaitMillis` at most, and gives how long it took, or undefined if it did not end. */
const endsWithin = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    const started = Date.now()
    for (let tries = 0; tries < (2 * LIMITS.maxRenderWaitMillis) / 20; tries++) {
      if (fiber.pollUnsafe() !== undefined) return Date.now() - started
      yield* Effect.sleep("20 millis")
    }
    return undefined
  })

/** Whether `millis` is the wait's bound, give or take a second's lag. */
const atTheBound = (millis: number | undefined) =>
  millis !== undefined &&
  millis >= LIMITS.maxRenderWaitMillis - 50 &&
  millis < LIMITS.maxRenderWaitMillis + 1_000

describe("a call's wait for renders", () => {
  it("is for the fields it enters: a person's SetValues answers while an agent's render of another field runs, in the form or another", async () => {
    const release = Latch.makeUnsafe(false)
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          yield* configRendered(session)
          const agent = yield* Effect.forkChild(
            asAgent(
              engine.setValues({ session, block: CONFIG, values: { Agent: ["{{ slow 0 }}"] } }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === "{{ slow 0 }}"))
          const answers = []
          for (const block of [CONFIG, OTHER]) {
            const person = yield* Effect.forkChild(
              engine.setValues({ session, block, values: { Person: "{{ took 4 p }}" } }),
            )
            yield* until(() => person.pollUnsafe() !== undefined)
            if (person.pollUnsafe() === undefined) answers.push("still waiting")
            else {
              const { errors, rendering } = yield* Fiber.join(person)
              const fields = fieldsOf(yield* engine.getBlock({ session, block }))
              const typed = fields?.find((field) => field.name === "Person")?.resolvedValue
              answers.push({ errors, rendering, typed })
            }
          }
          const agentRenders = calls.length
          yield* release.open
          yield* Fiber.join(agent)
          yield* engine.closeSession({ session })
          return { answers, agentStillRendered: agentRenders === calls.length }
        }),
      { answer: slowUntil(release), runbook: [SHARED, OTHER_FORM].join("\n\n") },
    )
    const typed = { _tag: "Shown" as const, value: "R(took 4 p)" }
    expect(seen).toEqual({
      answers: [
        // Its own field rendered; the agent's still renders, and has no error yet.
        { errors: {}, rendering: ["Agent"], typed },
        { errors: {}, rendering: undefined, typed },
      ],
      agentStillRendered: true,
    })
  })

  it("of a SetValues ends after LIMITS.maxRenderWaitMillis, and what still renders comes after by FieldsChanged", async () => {
    const release = Latch.makeUnsafe(false)
    const seen = await withRenderer(
      ({ open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          yield* let_
          const events: EventEnvelope[] = []
          yield* Effect.forkChild(
            Stream.runForEach(engine.events({ session }), (envelope) =>
              Effect.sync(() => events.push(envelope)),
            ),
          )
          const person = yield* Effect.forkChild(
            engine.setValues({ session, block: CONFIG, values: { Person: "{{ late 0 }}" } }),
          )
          const waited = yield* endsWithin(person)
          yield* release.open
          const { errors, rendering } = yield* Fiber.join(person)
          const shown = JSON.stringify({ _tag: "Shown", value: "R(late 0)" })
          yield* until(() =>
            resolvedSeen(events, CONFIG, "Person").some((value) => JSON.stringify(value) === shown),
          )
          yield* engine.closeSession({ session })
          return {
            atTheBound: atTheBound(waited),
            errors,
            rendering,
            after: resolvedSeen(events, CONFIG, "Person").at(-1),
          }
        }),
      { answer: slowUntil(release), runbook: SHARED },
    )
    expect(seen).toEqual({
      atTheBound: true,
      errors: {},
      rendering: ["Person"],
      after: { _tag: "Shown", value: "R(late 0)" },
    })
  }, 20_000)

  it("of a run is for the forms it reads, and ends after LIMITS.maxRenderWaitMillis", async () => {
    const release = Latch.makeUnsafe(false)
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          const opened = yield* engine.getSession({ session })
          yield* engine.trustSession({ session, hash: opened.trust.hash })
          yield* let_
          yield* configRendered(session)
          // Submitted, so a run reads the form as it is now, the agent's value too.
          for (const block of [CONFIG, OTHER]) yield* engine.runBlock({ session, block })
          const agent = yield* Effect.forkChild(
            asAgent(
              engine.setValues({ session, block: CONFIG, values: { Agent: ["{{ slow 0 }}"] } }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === "{{ slow 0 }}"))
          const run = (block: string) =>
            Effect.forkChild(engine.runBlock({ session, block: Schema.decodeSync(BlockId)(block) }))
          const other = yield* run("say_other")
          yield* until(() => other.pollUnsafe() !== undefined)
          const otherAnswered = other.pollUnsafe() !== undefined
          const config = yield* run("say_config")
          const waited = yield* endsWithin(config)
          yield* release.open
          const ran = [yield* Fiber.join(other), yield* Fiber.join(config)]
          yield* Fiber.join(agent)
          yield* engine.closeSession({ session })
          return { otherAnswered, atTheBound: atTheBound(waited), ran }
        }),
      { answer: slowUntil(release), runbook: [SHARED, OTHER_FORM].join("\n\n") },
    )
    expect(seen).toMatchObject({
      otherAnswered: true,
      atTheBound: true,
      ran: [
        { _tag: "Started" },
        // The agent's value still renders: the form can't be read yet.
        {
          _tag: "Refused",
          reason: {
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: "config", capability: "values" }],
          },
        },
      ],
    })
  }, 20_000)

  it("of a run holds no lock: a person's SetValues of another form answers while the run waits", async () => {
    const release = Latch.makeUnsafe(false)
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          const opened = yield* engine.getSession({ session })
          yield* engine.trustSession({ session, hash: opened.trust.hash })
          yield* let_
          yield* configRendered(session)
          for (const block of [CONFIG, OTHER]) yield* engine.runBlock({ session, block })
          const agent = yield* Effect.forkChild(
            asAgent(
              engine.setValues({ session, block: CONFIG, values: { Agent: ["{{ slow 0 }}"] } }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === "{{ slow 0 }}"))
          const run = yield* Effect.forkChild(
            engine.runBlock({ session, block: Schema.decodeSync(BlockId)("say_config") }),
          )
          // Time for the run to start its wait, which would hold the lock were it under it.
          yield* Effect.sleep("100 millis")
          const person = yield* Effect.forkChild(
            engine.setValues({ session, block: OTHER, values: { Name: "web" } }),
          )
          yield* until(() => person.pollUnsafe() !== undefined)
          const answered = {
            person: person.pollUnsafe() !== undefined,
            runWaits: run.pollUnsafe() === undefined,
          }
          yield* release.open
          yield* Fiber.join(person)
          yield* Fiber.join(run)
          yield* Fiber.join(agent)
          yield* engine.closeSession({ session })
          return answered
        }),
      { answer: slowUntil(release), runbook: [SHARED, OTHER_FORM].join("\n\n") },
    )
    expect(seen).toEqual({ person: true, runWaits: true })
  }, 20_000)

  /** An agent's run of say_config, waiting for config to render an agent's late value while the person makes `change`. */
  const agentRunAcross = (change: SettingsChange) => {
    const release = Latch.makeUnsafe(false)
    return withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const settings = yield* SettingsStore
          const session = yield* open
          const opened = yield* engine.getSession({ session })
          yield* engine.trustSession({ session, hash: opened.trust.hash })
          yield* let_
          yield* configRendered(session)
          yield* engine.runBlock({ session, block: CONFIG })
          const agent = yield* Effect.forkChild(
            asAgent(
              // Every value of the form it reads entered, so reviewed: its run asks no review first.
              engine.setValues({
                session,
                block: CONFIG,
                values: { Name: "web", Agent: ["{{ late 0 }}"], Person: "p" },
              }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === "{{ late 0 }}"))
          const run = yield* Effect.forkChild(
            asAgent(engine.runBlock({ session, block: Schema.decodeSync(BlockId)("say_config") })),
          )
          yield* Effect.sleep("100 millis")
          const waited = run.pollUnsafe() === undefined
          yield* settings.change(change)
          yield* release.open
          const ran = yield* Effect.result(Fiber.join(run))
          yield* Fiber.join(agent)
          yield* engine.closeSession({ session })
          return { waited, ran }
        }),
      {
        answer: slowUntil(release),
        runbook: [SHARED, OTHER_FORM].join("\n\n"),
        settings: { agentAccess: true, confirmAgentRuns: false },
      },
    )
  }

  it("of a run reads agent access again once it ends: turned off during it, an agent's run is refused", async () => {
    expect(await agentRunAcross({ agentAccess: false })).toMatchObject({
      waited: true,
      ran: { _tag: "Failure", failure: { _tag: "Forbidden", reason: "agentAccessOff" } },
    })
  }, 20_000)

  it("of a run reads confirmAgentRuns again once it ends: turned on during it, an agent's run asks for approval", async () => {
    expect(await agentRunAcross({ confirmAgentRuns: true })).toMatchObject({
      waited: true,
      ran: { _tag: "Success", success: { _tag: "AwaitingApproval" } },
    })
  }, 20_000)

  it("of a run that the session closes during is UnknownSession, and starts nothing", async () => {
    const release = Latch.makeUnsafe(false)
    const seen = await withRenderer(
      ({ calls, open: let_ }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* open
          const opened = yield* engine.getSession({ session })
          yield* engine.trustSession({ session, hash: opened.trust.hash })
          yield* let_
          yield* configRendered(session)
          yield* engine.runBlock({ session, block: CONFIG })
          const agent = yield* Effect.forkChild(
            asAgent(
              engine.setValues({ session, block: CONFIG, values: { Agent: ["{{ late 0 }}"] } }),
            ),
          )
          yield* until(() => calls.some(({ template }) => template === "{{ late 0 }}"))
          const run = yield* Effect.forkChild(
            engine.runBlock({ session, block: Schema.decodeSync(BlockId)("say_config") }),
          )
          yield* Effect.sleep("100 millis")
          const waited = run.pollUnsafe() === undefined
          yield* engine.closeSession({ session })
          yield* release.open
          const ran = yield* Effect.result(Fiber.join(run))
          yield* Effect.result(Fiber.join(agent))
          return { waited, ran }
        }),
      { answer: slowUntil(release), runbook: [SHARED, OTHER_FORM].join("\n\n") },
    )
    expect(seen).toMatchObject({
      waited: true,
      ran: { _tag: "Failure", failure: { _tag: "UnknownSession" } },
    })
  }, 20_000)

  it("of a run comes after what refuses an agent whatever the session holds: agent access off, and a choice only the person gives", async () => {
    /**
     * An agent's run of `block`, which reads the form that renders the
     * agent's slow value, with `answer` sent ahead: its answer, and whether
     * it came while that rendered.
     */
    const refusedWhileRendering = (
      settings: SettingsChange,
      block = "say_config",
      answer?: string,
    ) => {
      const release = Latch.makeUnsafe(false)
      return withRenderer(
        ({ calls, open: let_ }) =>
          Effect.gen(function* () {
            const engine = yield* Engine
            const session = yield* open
            const opened = yield* engine.getSession({ session })
            yield* engine.trustSession({ session, hash: opened.trust.hash })
            yield* let_
            yield* configRendered(session)
            yield* engine.runBlock({ session, block: CONFIG })
            const agent = yield* Effect.forkChild(
              asAgent(
                engine.setValues({ session, block: CONFIG, values: { Agent: ["{{ slow 0 }}"] } }),
              ),
            )
            yield* until(() => calls.some(({ template }) => template === "{{ slow 0 }}"))
            const run = yield* Effect.forkChild(
              Effect.flip(
                asAgent(
                  engine.runBlock({
                    session,
                    block: Schema.decodeSync(BlockId)(block),
                    ...(answer === undefined ? {} : { answer: { choice: answer, ahead: true } }),
                  }),
                ),
              ),
            )
            yield* until(() => run.pollUnsafe() !== undefined)
            const whileRendering = run.pollUnsafe() !== undefined
            yield* release.open
            const refused = yield* Fiber.join(run)
            yield* Fiber.join(agent)
            yield* engine.closeSession({ session })
            return { whileRendering, refused }
          }),
        {
          answer: slowUntil(release),
          runbook: [SHARED, OTHER_FORM, '<Wipe id="wipe" inputsId="config" />'].join("\n\n"),
          settings,
        },
      )
    }
    expect(await refusedWhileRendering({})).toMatchObject({
      whileRendering: true,
      refused: { _tag: "Forbidden", reason: "agentAccessOff" },
    })
    expect(await refusedWhileRendering({ agentAccess: true }, "wipe", "delete")).toMatchObject({
      whileRendering: true,
      refused: { _tag: "Forbidden", reason: "personOnlyChoice" },
    })
  }, 20_000)
})
