import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  CredentialError,
  defineDisplay,
  defineTask,
  type RunEnv,
  type TaskReads,
  type ViewInput,
} from "@runbooks/blocks-core/contract"
import type { Blocker } from "@runbooks/blocks-core/status"
import { RenderError } from "../errors/index.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import {
  Caller,
  type EngineEvent,
  LIMITS,
  type NextFilesState,
  type SettingsChange,
} from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const UPPER = "{{ .Name | upper }}"
const blockId = Schema.decodeSync(BlockId)

type Seen = Readonly<Record<string, unknown>>

const ran: Seen[] = []
const renderedFrom: Seen[] = []
const written: Seen[] = []
const previewed: Seen[] = []
let question: Deferred.Deferred<void> | undefined
let asking = 0
let upstream: Deferred.Deferred<void> | undefined
let scriptEnds: Deferred.Deferred<void> | undefined

const value: {
  gate: Deferred.Deferred<void> | undefined
  fail: boolean
  tooLong: boolean
} = { gate: undefined, fail: false, tooLong: false }

const renderer = Layer.succeed(BoilerplateRenderer, {
  renderFile: () => Effect.die("a value renders within its bounds"),
  renderFileStrict: () => Effect.die("a value renders within its bounds"),
  renderTemplate: () => Effect.die("a value renders no folder"),
  renderPreview: (template, variables) =>
    Effect.gen(function* () {
      if (template !== UPPER) return { text: template, length: template.length }
      if (value.gate !== undefined) yield* Deferred.await(value.gate)
      if (value.fail) return yield* new RenderError({ message: "boom" })
      if (value.tooLong)
        return yield* new RenderError({
          message: "slow",
          tookTooLong: true,
          millis: LIMITS.previewTimeLimitMillis,
        })
      const text = String(variables["Name"]).toUpperCase()
      return { text, length: text.length }
    }),
})

const shut = Effect.gen(function* () {
  value.gate = yield* Deferred.make<void>()
})

const open = Effect.suspend(() => {
  const gate = value.gate
  value.gate = undefined
  return gate === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(gate, undefined))
})

const seenOf = (reads: Pick<TaskReads, "values" | "outputs">, env: RunEnv = {}): Seen =>
  Object.fromEntries([
    ...Array.from(reads.values, ([name, held]) => [name, Redacted.value(held)] as const),
    ...Array.from(reads.outputs).flatMap(([block, outputs]) =>
      Array.from(outputs, ([key, held]) => [`${block}.${key}`, Redacted.value(held)] as const),
    ),
    ...Object.entries(env).map(([name, held]) => [`env.${name}`, Redacted.value(held)] as const),
  ])

const got = defineTask({
  name: "Got",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files", "process"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const seen = seenOf(reads)
      renderedFrom.push(seen)
      const fs = yield* FileSystem
      yield* Effect.orDie(fs.writeFile(`${into}/got.txt`, JSON.stringify(seen)))
    }),
  run: (_p, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        ran.push(seenOf(input, input.env))
        const { rendered } = input
        if (rendered === undefined) return yield* Effect.die("A Got's run is given its render.")
        const fs = yield* FileSystem
        for (const at of rendered.files)
          yield* Effect.orDie(
            fs.copyFile(`${rendered.folder}/${at}`, `${input.paths.output}/${at}`),
          )
        return Stream.empty
      }),
    ),
  instruction: () => [],
})

const ownGot = defineTask({
  name: "OwnGot",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ variables: Schema.Array(ToyField) }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  runbookFiles: () => [],
  provides: ["run", "values"],
  effects: ["files", "process"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) => got.renderOutput!({}, reads, into),
  run: (_p, input) => got.run({}, input),
  instruction: () => [],
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
})

const scripted = defineTask({
  name: "Scripted",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ command: Schema.String, title: Schema.optionalKey(Schema.String) }),
  shown: { props: ["title"] },
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({}),
  scripts: () => [{ _tag: "Prop", prop: "command" }],
  run: (_p, input) =>
    Stream.suspend(() => {
      ran.push(seenOf(input, input.env))
      return scriptEnds === undefined
        ? Stream.empty
        : Stream.fromEffectDrain(Deferred.await(scriptEnds))
    }),
  instruction: () => [],
})

const waits = defineTask({
  ...got,
  name: "Waits",
  question: {
    choices: [{ key: "go", label: "Go", does: "goes on" }],
    ask: () =>
      Effect.gen(function* () {
        asking += 1
        if (question !== undefined) yield* Deferred.await(question)
        return Option.none()
      }),
  },
})

const emit = defineTask({
  name: "Emit",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: () => ({ v: { sensitive: false } }),
  run: () =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (upstream !== undefined) yield* Deferred.await(upstream)
        return Stream.make({
          _tag: "Output",
          key: "v",
          value: upstream === undefined ? "web" : "api",
        } as const)
      }),
    ),
  instruction: () => [],
})

const peek = defineDisplay({
  name: "Peek",
  since: "0.1.0",
  class: "display",
  props: Schema.Struct({ text: Schema.String }),
  children: { kind: "none" },
  asWritten: ["text"],
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  viewData: {
    schema: Schema.Struct({ seen: Schema.String }),
    does: "show what it reads",
    templates: (p) => [p.text],
    read: (_p, input: ViewInput) =>
      Effect.sync(() => {
        const seen: Record<string, unknown> = Object.fromEntries([
          ...input.values,
          ...Array.from(input.outputs).flatMap(([block, outputs]) =>
            Array.from(outputs, ([key, text]) => [`${block}.${key}`, text] as const),
          ),
        ])
        previewed.push(seen)
        return { seen: JSON.stringify(seen) }
      }),
  },
})

const REGISTRY = {
  ...TOY_REGISTRY,
  Got: got,
  OwnGot: ownGot,
  Waits: waits,
  Scripted: scripted,
  Emit: emit,
  Peek: peek,
}

const turns = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
})

const settle = Effect.gen(function* () {
  for (let step = 0; step < 40; step++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
  yield* turns
})

const eventually = <A, E, R>(get: Effect.Effect<A, E, R>, done: (got: A) => boolean) =>
  Effect.gen(function* () {
    let last = yield* get
    for (let step = 0; !done(last); step++) {
      if (step >= 100) throw new Error(`It never came: ${JSON.stringify(last)}`)
      yield* turns
      yield* TestClock.adjust(10)
      last = yield* get
    }
    return last
  })

const outputFiles = (fs: FileSystemShape): FileSystemShape => {
  const noted = <A, E, R>(to: string, write: Effect.Effect<A, E, R>) =>
    Effect.tap(write, () =>
      to.startsWith("/work/") && to.endsWith("/got.txt")
        ? Effect.orDie(fs.readFile(to)).pipe(
            Effect.map((text) => void written.push(JSON.parse(text) as Seen)),
          )
        : Effect.void,
    )
  return {
    ...fs,
    writeFile: (...args) => noted(args[0], fs.writeFile(...args)),
    copyFile: (...args) => noted(args[1], fs.copyFile(...args)),
    rename: (...args) => noted(args[1], fs.rename(...args)),
  }
}

interface Options {
  readonly settings?: SettingsChange
  readonly providers?: Readonly<Record<string, () => ScriptedProvider>>
  readonly calls?: ProviderCall[]
}

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem | SettingsStore>,
  { settings = {}, providers = {}, calls = [] }: Options = {},
): Promise<A> => {
  for (const log of [ran, renderedFrom, written, previewed]) log.length = 0
  value.gate = undefined
  value.fail = false
  value.tooLong = false
  question = undefined
  asking = 0
  upstream = undefined
  scriptEnds = undefined
  return Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders(providers, calls)),
      Effect.provide(testSettingsStore({ autoAccept: false, ...settings })),
      Effect.provide(testSessionStore({})),
      Effect.provide(makeTestGitClient()),
      Effect.provide(renderer),
      Effect.provide(
        Layer.succeed(FileSystem, outputFiles(testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]))),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const opened = (
  forms: ReadonlyArray<string> = [],
  beforeTrust: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const fs = yield* FileSystem
    const result = yield* engine.openSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session, trust } = result.session
    yield* beforeTrust
    yield* engine.trustSession({ session, hash: trust.hash })
    const target = (block: string) => ({ session, block: blockId(block) })
    yield* settle
    for (const form of forms) {
      const submitted = yield* engine.runBlock(target(form))
      if (submitted._tag === "Refused") throw new Error(`${form}: ${JSON.stringify(submitted)}`)
    }
    yield* settle
    const { blocks } = yield* engine.getDocument({ session })
    const shown = (block: string) =>
      Effect.map(engine.getSession({ session }), (view) =>
        view.shown.find((at) => at.index === blocks.findIndex((found) => found.id === block)),
      )
    const eventsNow = Effect.map(
      engine.readEvents({ session, timeoutMillis: 0 }),
      (page): ReadonlyArray<EngineEvent> => page.events.map(({ event }) => event),
    )
    return {
      engine,
      session,
      target,
      shown,
      events: eventsNow,
      set: (block: string, values: Readonly<Record<string, string>>) =>
        Effect.andThen(Effect.forkChild(engine.setValues({ ...target(block), values })), settle),
      run: (block = "gen") => engine.runBlock(target(block)),
      block: (block = "gen") => engine.getBlock(target(block)),
      ended: (block = "gen") => engine.waitForBlock({ ...target(block), timeoutMillis: 1_000 }),
      nextFiles: Effect.map(shown("gen"), (at): NextFilesState | undefined => at?.nextFiles),
      onDisk: Effect.map(Effect.result(fs.readFile(`/work/${session}/generated/got.txt`)), (read) =>
        read._tag === "Success" ? (JSON.parse(read.success) as Seen) : undefined,
      ),
      resolved: Effect.map(eventsNow, (events) =>
        events.flatMap((event) => (event._tag === "ApprovalResolved" ? [event.approved] : [])),
      ),
    }
  })

const yaml = (start: string, close: string, fields: ReadonlyArray<string>) =>
  [start, "```yaml", ...fields, "```", close].join("\n")

const page = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

const field = (name: string, rest: ReadonlyArray<string>) => [
  `- name: ${name}`,
  "  type: string",
  ...rest,
]

const nameAndLabel = (sensitive: boolean) => [
  ...field("Name", ["  default: web", ...(sensitive ? ["  sensitive: true"] : [])]),
  ...field("Label", [`  default: "${UPPER}"`]),
]

const source = (sensitive = false) =>
  yaml('<Form id="src">', "</Form>", [
    ...nameAndLabel(sensitive),
    ...field("Other", ["  default: o"]),
  ])

const PATH_FIELD = field("Path", ['  default: "{{ .outputs.src.Label }}/live"'])
const MID = yaml('<Form id="mid">', "</Form>", PATH_FIELD)
const reader = (env: string, attributes = "") =>
  `<Got id="gen"${attributes} env={{ LABEL: ${JSON.stringify(env)} }} />`

interface Way {
  readonly name: string
  readonly runbook: (sensitive?: boolean) => string
  readonly forms: ReadonlyArray<string>
  readonly changed: string
  readonly key: string
  readonly before: string
  readonly after: string
  readonly refused: ReadonlyArray<Blocker>
  readonly nextFilesDuring: NextFilesState["_tag"] | undefined
  readonly byInputsId?: true
}

const empty = (block: string, input: string): Blocker => ({
  _tag: "EmptyInput",
  block: blockId(block),
  input,
})

const waitingFor = (block: string): Blocker => ({
  _tag: "WaitingFor",
  block: blockId(block),
  capability: "values",
})

const WEB = { before: "WEB", after: "API" }
const PATHS = { before: "WEB/live", after: "API/live" }

const BY_OUTPUT: Way = {
  name: "another form's output in env",
  runbook: (sensitive) => page(source(sensitive), reader("{{ .outputs.src.Label }}")),
  forms: ["src"],
  changed: "src",
  key: "src.Label",
  ...WEB,
  refused: [empty("src", "Label")],
  nextFilesDuring: "Rendering",
}

const BY_INPUTS_ID: Way = {
  name: "inputsId",
  runbook: (sensitive) => page(source(sensitive), '<Got id="gen" inputsId={["src"]} />'),
  forms: ["src"],
  changed: "src",
  key: "Label",
  ...WEB,
  refused: [waitingFor("src")],
  nextFilesDuring: undefined,
  byInputsId: true,
}

const WAYS: ReadonlyArray<Way> = [
  BY_OUTPUT,
  BY_INPUTS_ID,
  {
    name: "its own field that reads another form's output",
    runbook: (sensitive) =>
      page(source(sensitive), yaml('<OwnGot id="gen">', "</OwnGot>", PATH_FIELD)),
    forms: ["src"],
    changed: "src",
    key: "Path",
    ...PATHS,
    refused: [empty("gen", "Path"), empty("src", "Label")],
    nextFilesDuring: "Rendering",
  },
  {
    name: "its own field that renders by itself",
    runbook: (sensitive = false) => yaml('<OwnGot id="gen">', "</OwnGot>", nameAndLabel(sensitive)),
    forms: [],
    changed: "gen",
    key: "Label",
    ...WEB,
    refused: [empty("gen", "Label")],
    nextFilesDuring: "Rendering",
  },
  {
    name: "one more remove, by output",
    runbook: (sensitive) => page(source(sensitive), MID, reader("{{ .outputs.mid.Path }}")),
    forms: ["src", "mid"],
    changed: "src",
    key: "mid.Path",
    ...PATHS,
    refused: [empty("mid", "Path")],
    nextFilesDuring: "Rendering",
  },
  {
    name: "one more remove, by inputsId",
    runbook: (sensitive) => page(source(sensitive), MID, '<Got id="gen" inputsId={["mid"]} />'),
    forms: ["src", "mid"],
    changed: "src",
    key: "Path",
    ...PATHS,
    refused: [waitingFor("mid")],
    nextFilesDuring: undefined,
    byInputsId: true,
  },
]

const valuesAt = (log: ReadonlyArray<Seen>, key: string) => log.map((seen) => seen[key])

const sorted = (by: ReadonlyArray<Blocker>) =>
  [...by].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))

describe("a person's run pressed while a value it reads renders", () => {
  for (const way of WAYS)
    it(`waits, then starts with the full value: ${way.name}`, async () => {
      await withEngine(
        way.runbook(),
        Effect.gen(function* () {
          const rb = yield* opened(way.forms)
          yield* shut
          yield* rb.set(way.changed, { Name: "api" })
          const running = yield* Effect.forkChild(rb.run())
          yield* settle
          expect([valuesAt(ran, way.key), running.pollUnsafe()]).toEqual([[], undefined])
          yield* open
          expect((yield* Fiber.join(running))._tag).toBe("Started")
          yield* rb.ended()
          expect(valuesAt(ran, way.key)).toEqual([way.after])
        }),
      )
    })
})

describe("a person's run pressed with the version drawn while the value renders", () => {
  it("doesn't start with a blank: it is refused NextRunChanged, and the new version runs", async () => {
    await withEngine(
      page(
        source(),
        '<Scripted id="gen" command="echo" env={{ LABEL: "{{ .outputs.src.Label }}" }} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        const version = Effect.map(rb.shown("gen"), (at) => at!.nextRun!.version)
        const press = (nextRunVersion: Effect.Success<typeof version>) =>
          rb.engine.runBlock({ ...rb.target("gen"), nextRunVersion })
        yield* shut
        yield* rb.set("src", { Name: "api" })
        const drawn = yield* version
        const running = yield* Effect.forkChild(press(drawn))
        yield* settle
        expect([running.pollUnsafe(), ran]).toEqual([undefined, []])
        yield* open
        expect([yield* Fiber.join(running), ran]).toEqual([
          { _tag: "Refused", reason: { _tag: "NextRunChanged" } },
          [],
        ])
        yield* settle
        expect((yield* press(yield* version))._tag).toBe("Started")
        yield* rb.ended()
        expect(valuesAt(ran, "env.LABEL")).toEqual(["API"])
      }),
    )
  })
})

describe("a person's run of a value that renders past the wait", () => {
  for (const way of WAYS)
    it(`is refused, naming what it waited for, and runs nothing: ${way.name}`, async () => {
      await withEngine(
        way.runbook(),
        Effect.gen(function* () {
          const rb = yield* opened(way.forms)
          yield* shut
          yield* rb.set(way.changed, { Name: "api" })
          const running = yield* Effect.forkChild(rb.run())
          yield* turns
          yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
          const refused = yield* Fiber.join(running)
          const reason =
            refused._tag === "Refused" && refused.reason._tag === "Blocked"
              ? { ...refused, reason: { _tag: "Blocked", by: sorted(refused.reason.by) } }
              : refused
          expect([reason, valuesAt(ran, way.key)]).toEqual([
            { _tag: "Refused", reason: { _tag: "Blocked", by: sorted(way.refused) } },
            [],
          ])
        }),
      )
    })
})

const PW = yaml('<Form id="pw">', "</Form>", field("Pw", ["  sensitive: true"]))

const askedThenRendering = (way: Way) =>
  Effect.gen(function* () {
    const rb = yield* opened(way.forms)
    for (const block of new Set([...way.forms, "gen"]))
      yield* asAgent(rb.engine.confirmValues(rb.target(block))).pipe(Effect.ignore)
    yield* settle
    const asked = yield* asAgent(rb.run())
    if (asked._tag !== "AwaitingApproval") throw new Error(`Not asked: ${JSON.stringify(asked)}`)
    yield* shut
    yield* rb.set("pw", { Pw: "pw-SECRET" })
    const approve = Effect.result(
      rb.engine.resolveApproval({
        session: rb.session,
        approval: asked.approval,
        approve: true,
      }),
    )
    return { rb, approve, approval: asked.approval }
  })

const AGENTS = { settings: { agentAccess: true, confirmAgentRuns: true } }

describe("an approved agent's run whose value renders again between the request and the approval", () => {
  for (const way of WAYS)
    if (way.byInputsId === true)
      it(`is withdrawn as soon as the value renders again: ${way.name}`, async () => {
        await withEngine(
          page(PW, way.runbook(true)),
          Effect.gen(function* () {
            const { rb } = yield* askedThenRendering(way)
            expect([yield* rb.resolved, valuesAt(ran, way.key)]).toEqual([[false], []])
          }),
          AGENTS,
        )
      })
    else {
      it(`waits, then starts with the full value: ${way.name}`, async () => {
        await withEngine(
          page(PW, way.runbook(true)),
          Effect.gen(function* () {
            const { rb, approve } = yield* askedThenRendering(way)
            const approving = yield* Effect.forkChild(approve)
            yield* settle
            expect([approving.pollUnsafe(), valuesAt(ran, way.key)]).toEqual([undefined, []])
            yield* open
            yield* Fiber.join(approving)
            yield* rb.ended()
            expect([yield* rb.resolved, valuesAt(ran, way.key)]).toEqual([[true], [way.before]])
          }),
          AGENTS,
        )
      })

      it(`is withdrawn once the render outlasts the wait: ${way.name}`, async () => {
        await withEngine(
          page(PW, way.runbook(true)),
          Effect.gen(function* () {
            const { rb, approve } = yield* askedThenRendering(way)
            const approving = yield* Effect.forkChild(approve)
            yield* turns
            yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
            yield* Fiber.join(approving)
            yield* settle
            expect([yield* rb.resolved, valuesAt(ran, way.key)]).toEqual([[false], []])
          }),
          AGENTS,
        )
      })
    }
})

interface Unread {
  readonly name: string
  readonly runbook: string
  readonly forms: ReadonlyArray<string>
  readonly env: string
  readonly before?: (
    rb: Effect.Success<ReturnType<typeof opened>>,
  ) => Effect.Effect<unknown, unknown, Caller>
}

const UNREAD: ReadonlyArray<Unread> = [
  {
    name: "another output of the same form",
    runbook: page(source(), reader("{{ .outputs.src.Other }}")),
    forms: ["src"],
    env: "o",
  },
  {
    name: "an output only in the arm of an if not taken",
    runbook: page(
      source(),
      reader('{{ if eq .outputs.src.Other "o" }}fixed{{ else }}{{ .outputs.src.Label }}{{ end }}'),
    ),
    forms: ["src"],
    env: "fixed",
  },
  {
    name: "a value entered by hand in place of the output",
    runbook: page(source(), reader("{{ .outputs.src.Label }}")),
    forms: [],
    env: "typed",
    before: (rb) =>
      rb.engine.enterOutputs({
        ...rb.target("gen"),
        outputs: [{ block: blockId("src"), key: "Label", value: "typed" }],
      }),
  },
  {
    name: "a middle form with a literal typed over the field that read it",
    runbook: page(source(), MID, reader("{{ .outputs.mid.Path }}")),
    forms: ["src", "mid"],
    env: "literal",
    before: (rb) =>
      Effect.andThen(rb.set("mid", { Path: "literal" }), Effect.andThen(rb.run("mid"), settle)),
  },
]

describe("a run of a block that doesn't read the value that renders", () => {
  for (const unread of UNREAD)
    it(`starts at once: ${unread.name}`, async () => {
      await withEngine(
        unread.runbook,
        Effect.gen(function* () {
          const rb = yield* opened(unread.forms)
          if (unread.before !== undefined) yield* unread.before(rb)
          yield* shut
          yield* rb.set("src", { Name: "api" })
          const running = yield* Effect.forkChild(rb.run())
          yield* settle
          expect([running.pollUnsafe() !== undefined, valuesAt(ran, "env.LABEL")]).toEqual([
            true,
            [unread.env],
          ])
        }),
      )
    })
})

describe("a value entered by hand for an output that is also read outside env", () => {
  it("stands in for it there too: the run starts at once", async () => {
    await withEngine(
      page(
        source(),
        '<Scripted id="gen" command="echo" title="{{ .outputs.src.Label }}" env={{ LABEL: "{{ .outputs.src.Label }}" }} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened([], shut)
        yield* rb.engine.enterOutputs({
          ...rb.target("gen"),
          outputs: [{ block: blockId("src"), key: "Label", value: "typed" }],
        })
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([running.pollUnsafe() !== undefined, valuesAt(ran, "env.LABEL")]).toEqual([
          true,
          ["typed"],
        ])
      }),
    )
  })
})

describe("a run that waits for a render", () => {
  it("doesn't hold up the run of a block that reads another output", async () => {
    await withEngine(
      page(
        source(),
        reader("{{ .outputs.src.Label }}"),
        '<Got id="other" env={{ LABEL: "{{ .outputs.src.Other }}" }} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* shut
        yield* rb.set("src", { Name: "api" })
        const waiting = yield* Effect.forkChild(rb.run())
        yield* settle
        const other = yield* Effect.forkChild(rb.run("other"))
        yield* settle
        expect([
          waiting.pollUnsafe(),
          other.pollUnsafe() !== undefined,
          valuesAt(ran, "env.LABEL"),
        ]).toEqual([undefined, true, ["o"]])
        yield* open
        yield* Fiber.join(waiting)
      }),
    )
  })
})

describe("the next files of a task whose value renders", () => {
  for (const way of WAYS)
    it(`are ${way.nextFilesDuring ?? "absent"}, never made with a blank, and hold the full value after: ${way.name}`, async () => {
      await withEngine(
        way.runbook(),
        Effect.gen(function* () {
          const rb = yield* opened(way.forms)
          expect((yield* rb.run())._tag).toBe("Started")
          yield* rb.ended()
          yield* settle
          renderedFrom.length = 0
          yield* shut
          yield* rb.set(way.changed, { Name: "api" })
          const during = yield* Effect.result(rb.engine.getNextFiles(rb.target("gen")))
          expect({
            state: (yield* rb.nextFiles)?._tag,
            listed: during._tag,
            renderedFrom: valuesAt(renderedFrom, way.key),
          }).toEqual({ state: way.nextFilesDuring, listed: "Failure", renderedFrom: [] })
          yield* open
          yield* eventually(rb.nextFiles, (state) => state?._tag === "Rendered")
          const next = yield* rb.engine.getNextFiles(rb.target("gen"))
          const added = next.files.flatMap((file) =>
            file.diff._tag === "Lines"
              ? file.diff.lines.flatMap(({ kind, text }) =>
                  kind === "addition" ? [(JSON.parse(text) as Seen)[way.key]] : [],
                )
              : [],
          )
          expect([added, valuesAt(renderedFrom, way.key)]).toEqual([[way.after], [way.after]])
        }),
      )
    })
})

const AUTO: Options = {
  settings: { autoAccept: true, editedFiles: "ask", agentAccess: true },
}

const writtenOnce = (way: Way) =>
  Effect.gen(function* () {
    const rb = yield* opened(way.forms)
    expect((yield* rb.run())._tag).toBe("Started")
    yield* rb.ended()
    yield* eventually(rb.onDisk, (seen) => seen !== undefined)
    yield* settle
    expect((yield* rb.onDisk)?.[way.key]).toBe(way.before)
    written.length = 0
    yield* shut
    return rb
  })

describe("auto-accept of what reads a value that renders", () => {
  for (const way of WAYS) {
    it(`writes a person's change once the render ends, and never a blank: ${way.name}`, async () => {
      await withEngine(
        way.runbook(),
        Effect.gen(function* () {
          const rb = yield* writtenOnce(way)
          yield* rb.set(way.changed, { Name: "api" })
          expect([valuesAt(written, way.key), (yield* rb.onDisk)?.[way.key]]).toEqual([
            [],
            way.before,
          ])
          yield* open
          yield* eventually(rb.onDisk, (seen) => seen?.[way.key] === way.after)
          yield* settle
          expect(valuesAt(written, way.key)).toEqual([way.after])
        }),
        AUTO,
      )
    })

    it(`leaves an agent's change made during the wait for the person: ${way.name}`, async () => {
      await withEngine(
        way.runbook(),
        Effect.gen(function* () {
          const rb = yield* writtenOnce(way)
          yield* rb.set(way.changed, { Name: "api" })
          yield* asAgent(rb.set(way.changed, { Name: "bot" }))
          yield* open
          yield* eventually(rb.nextFiles, (state) => state?._tag === "Rendered")
          yield* settle
          const next = yield* rb.engine.getNextFiles(rb.target("gen"))
          expect([next.waits, valuesAt(written, way.key), (yield* rb.onDisk)?.[way.key]]).toEqual([
            "agentChange",
            [],
            way.before,
          ])
        }),
        AUTO,
      )
    })

    it(`writes the default as written when the render fails, and never a blank: ${way.name}`, async () => {
      await withEngine(
        way.runbook(),
        Effect.gen(function* () {
          const rb = yield* writtenOnce(way)
          yield* rb.set(way.changed, { Name: "api" })
          value.fail = true
          yield* open
          const asWritten = way.before.replace("WEB", UPPER)
          yield* eventually(rb.onDisk, (seen) => seen?.[way.key] === asWritten)
          yield* settle
          expect(valuesAt(written, way.key)).toEqual([asWritten])
        }),
        AUTO,
      )
    })

    // A form that reads the field's form through its output then waits for it, and gives an empty output.
    if (way.name === "one more remove, by output") continue
    it(`leaves the old file when the render takes too long: ${way.name}`, async () => {
      await withEngine(
        way.runbook(),
        Effect.gen(function* () {
          const rb = yield* writtenOnce(way)
          yield* rb.set(way.changed, { Name: "api" })
          value.tooLong = true
          yield* open
          yield* settle
          yield* settle
          const view = yield* rb.block(way.changed)
          const { fields } = way.changed === "gen" ? asTask(view) : asForm(view)
          expect({
            error: fields?.find(({ name }) => name === "Label")?.error,
            written: valuesAt(written, way.key),
            onDisk: (yield* rb.onDisk)?.[way.key],
          }).toEqual({
            error: expect.stringContaining(`took over ${LIMITS.previewTimeLimitMillis} ms`),
            written: [],
            onDisk: way.before,
          })
        }),
        AUTO,
      )
    })
  }
})

const shownText = (text: string) => ({ _tag: "Shown", value: text }) as const

describe("the published outputs of a form whose field renders", () => {
  for (const [name, runbook, forms, form, key, others, full] of [
    [
      "the rendering field's own output",
      BY_OUTPUT.runbook(),
      ["src"],
      "src",
      "Label",
      { Name: shownText("api"), Other: shownText("o") },
      "API",
    ],
    [
      "the output of a field computed from it",
      page(source(), MID),
      ["src", "mid"],
      "mid",
      "Path",
      {},
      "API/live",
    ],
  ] as const)
    it(`leave the key out until it is there: ${name}`, async () => {
      await withEngine(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened(forms)
          const published = Effect.map(rb.events, (events) =>
            events.flatMap((event) =>
              event._tag === "OutputsPublished" && event.block === blockId(form)
                ? [event.outputs[key]]
                : [],
            ),
          )
          const before = (yield* published).length
          const outputs = Effect.map(
            rb.engine.getOutputs({ session: rb.session }),
            (all) => all[form] ?? {},
          )
          const viewed = Effect.map(rb.block(form), (view) => asForm(view).outputs ?? {})
          yield* shut
          yield* rb.set("src", { Name: "api" })
          expect({ outputs: yield* outputs, view: yield* viewed }).toEqual({
            outputs: others,
            view: others,
          })
          yield* open
          yield* settle
          expect({ outputs: (yield* outputs)[key], view: (yield* viewed)[key] }).toEqual({
            outputs: shownText(full),
            view: shownText(full),
          })
          const since = (yield* published).slice(before)
          expect(since.filter((sent) => sent !== undefined)).toEqual([shownText(full)])
        }),
      )
    })
})

describe("a show condition on an output that renders", () => {
  const conditional = (is: string, unknown: string) =>
    page(
      source(),
      `<When id="cond" of="src" key="Label" is={["${is}"]} whenUnknown="${unknown}">\n\n<Got id="gen" />\n\n</When>`,
    )

  for (const unknown of ["show", "hide"] as const)
    for (const [is, shows] of [
      ["API", true],
      ["WEB", false],
    ] as const)
      it(`whenUnknown ${unknown}, a value that then ${shows ? "shows" : "hides"} it: it and the block inside are as unknown, and a run waits for the value`, async () => {
        await withEngine(
          conditional(is, unknown),
          Effect.gen(function* () {
            const rb = yield* opened(["src"])
            const hidden = Effect.all([
              Effect.map(rb.shown("cond"), (at) => at?.hidden === true),
              Effect.map(rb.shown("gen"), (at) => at?.hidden === true),
            ])
            yield* shut
            yield* rb.set("src", { Name: "api" })
            expect(yield* hidden).toEqual([unknown === "hide", unknown === "hide"])
            const running = yield* Effect.forkChild(rb.run())
            yield* settle
            expect([running.pollUnsafe(), ran.length]).toEqual([undefined, 0])
            yield* open
            const answer = yield* Fiber.join(running)
            yield* settle
            expect([
              answer._tag === "Refused" ? answer.reason._tag : answer._tag,
              yield* hidden,
              ran.length,
            ]).toEqual(shows ? ["Started", [false, false], 1] : ["Hidden", [true, true], 0])
          }),
        )
      })
})

describe("a preview that reads a value that renders", () => {
  const PREVIEWS = [
    ["by output", "{{ .outputs.src.Label }}", "src.Label", ""],
    ["by inputsId", "{{ .inputs.Label }}", "Label", ' inputsId={["src"]}'],
  ] as const

  const viewDataOfPeek = (rb: Effect.Success<ReturnType<typeof opened>>) =>
    Effect.map(rb.shown("gen"), (at) => at?.viewData)

  const runbook = (text: string, attributes: string) =>
    page(source(), `<Peek id="gen" text="${text}"${attributes} />`)

  for (const [name, text, key, attributes] of PREVIEWS) {
    it(`keeps what it showed, then reads the full value: ${name}`, async () => {
      await withEngine(
        runbook(text, attributes),
        Effect.gen(function* () {
          const rb = yield* opened(["src"])
          yield* eventually(viewDataOfPeek(rb), (view) => view?._tag === "Read")
          const before = yield* viewDataOfPeek(rb)
          previewed.length = 0
          yield* shut
          yield* rb.set("src", { Name: "api" })
          expect([valuesAt(previewed, key), yield* viewDataOfPeek(rb)]).toEqual([[], before!])
          yield* open
          yield* settle
          expect(valuesAt(previewed, key)).toEqual(["API"])
        }),
      )
    })
  }

  it("is Reading until the value is there, when it showed nothing: by inputsId", async () => {
    const [, text, key, attributes] = PREVIEWS[1]
    await withEngine(
      runbook(text, attributes),
      Effect.gen(function* () {
        const rb = yield* opened([], shut)
        expect([valuesAt(previewed, key), (yield* viewDataOfPeek(rb))?._tag]).toEqual([
          [],
          "Reading",
        ])
        yield* open
        yield* settle
        expect(valuesAt(previewed, key)).toEqual(["WEB"])
      }),
    )
  })
})

describe("a dropdown whose options come from an output that renders", () => {
  const RUNBOOK_TEXT = page(
    yaml('<Form id="src">', "</Form>", [
      ...field("Name", [`  default: '["web"]'`]),
      ...field("Label", [`  default: "${UPPER}"`]),
    ]),
    yaml('<OwnGot id="gen">', "</OwnGot>", [
      "- name: Choice",
      "  type: enum",
      "  options: { _tag: FromOutput, block: src, output: Label }",
      "  default: API",
    ]),
  )

  it("has no error and no options, says which block it waits for, and a run waits for it", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        const choice = Effect.map(rb.block(), (view) => {
          const found = asTask(view).fields?.find(({ name }) => name === "Choice")
          return found?.type === "enum"
            ? {
                error: found.error,
                options: found.options ?? [],
                optionsWaitFor: found.optionsWaitFor,
              }
            : found
        })
        yield* shut
        yield* rb.set("src", { Name: '["api"]' })
        const during = yield* choice
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect({ during, answered: running.pollUnsafe(), ran: ran.length }).toEqual({
          during: { error: undefined, options: [], optionsWaitFor: [blockId("src")] },
          answered: undefined,
          ran: 0,
        })
        yield* open
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        yield* rb.ended()
        expect(valuesAt(ran, "Choice")).toEqual(["API"])
      }),
    )
  })
})

describe("a field shown by a field that renders", () => {
  const FIELDS = yaml('<Form id="src">', "</Form>", [
    ...nameAndLabel(false),
    ...field("Extra", ["  default: dflt", "  showWhen: { Label: [WEB] }"]),
  ])

  it("gives a run that reads only it the typed value once the render ends, not the default", async () => {
    await withEngine(
      page(FIELDS, reader("{{ .outputs.src.Extra }}")),
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set("src", { Extra: "typed" })
        yield* rb.run("src")
        yield* settle
        yield* shut
        yield* rb.set("src", { Name: "Web" })
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([running.pollUnsafe(), valuesAt(ran, "env.LABEL")]).toEqual([undefined, []])
        yield* open
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        yield* rb.ended()
        expect(valuesAt(ran, "env.LABEL")).toEqual(["typed"])
      }),
    )
  })
})

describe("a sign-in block whose prop reads an output that renders", () => {
  const cloud = (): ScriptedProvider => {
    let pinned = ""
    const identity = (account: string) => ({
      principal: "arn:cloud::111",
      kind: "user" as const,
      method: "sso",
      targets: { account: { id: account, name: "acct" } },
    })
    return {
      info: {
        methods: [{ name: "sso", label: "SSO", fields: [] }],
        levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
        sources: [],
        requirements: [],
        names: ["CLOUD_TOKEN"],
      },
      detect: (_sources, constraints) =>
        Effect.sync(() => {
          pinned = constraints.pins["account"] ?? ""
          return Option.some({ identity: identity(pinned), source: "env" })
        }),
      select: (targets) =>
        targets["account"] === pinned
          ? Effect.succeed(identity(pinned))
          : Effect.fail(
              new CredentialError({ kind: "pinMismatch", message: `The block pins ${pinned}.` }),
            ),
      env: Effect.succeed({ values: [], expiresAt: Option.none() }),
      signOut: Effect.void,
    }
  }
  const RUNBOOK_TEXT = page(
    yaml('<Form id="base">', "</Form>", field("Name", ["  default: web"])),
    yaml('<Form id="src">', "</Form>", [
      ...field("Name", ['  default: "{{ .outputs.base.Name }}"']),
      ...field("Label", [`  default: "${UPPER}"`]),
    ]),
    '<CloudLogin id="gen" account="{{ .outputs.src.Label }}" />',
  )
  const calls: ProviderCall[] = []
  const accounts = () =>
    calls.flatMap(({ method, args }) =>
      method === "detect"
        ? [(args[1] as { readonly pins?: { readonly account?: string } }).pins?.account]
        : [],
    )
  const selected = () =>
    calls.flatMap(({ method, args }) =>
      method === "select" ? [(args[0] as { readonly account?: string }).account] : [],
    )

  it("is Blocked by the field while the value renders, then signs in with the full value only", async () => {
    calls.length = 0
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened(["base", "src"])
        const status = Effect.map(rb.block(), (view) => asCredential(view).status)
        expect(accounts()).toEqual(["WEB"])
        yield* shut
        yield* rb.set("base", { Name: "api" })
        yield* rb.run("base")
        yield* settle
        expect([accounts(), yield* status]).toEqual([
          ["WEB"],
          { _tag: "Blocked", by: [empty("src", "Label")] },
        ])
        yield* open
        yield* settle
        expect(yield* status).toEqual({ _tag: "Done", outcome: "success" })
        expect(asCredential(yield* rb.block()).credential).toMatchObject({
          _tag: "Ready",
          identity: { targets: { account: { id: "API" } } },
        })
        expect(new Set(accounts())).toEqual(new Set(["WEB", "API"]))
        expect(selected().filter((account) => !account)).toEqual([])
      }),
      { providers: { cloud }, calls },
    )
  })
})

describe("a run past the wait whose value renders again while it checks its question", () => {
  const RUNBOOK_TEXT = page(
    '<Emit id="up" />',
    yaml('<Form id="src">', "</Form>", [
      ...field("Name", ['  default: "{{ .outputs.up.v }}"']),
      ...field("Label", [`  default: "${UPPER}"`]),
    ]),
    '<Waits id="gen" env={{ LABEL: "{{ .outputs.src.Label }}" }} />',
  )

  it("doesn't run with the blank: it is refused, naming the field", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.run("up")
        yield* rb.ended("up")
        yield* settle
        yield* rb.run("src")
        yield* settle
        const release = yield* Deferred.make<void>()
        upstream = release
        yield* rb.run("up")
        yield* settle
        question = yield* Deferred.make<void>()
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([asking, running.pollUnsafe()]).toEqual([1, undefined])
        yield* shut
        yield* Deferred.succeed(release, undefined)
        yield* settle
        yield* Deferred.succeed(question, undefined)
        const answer = yield* Fiber.join(running)
        yield* settle
        expect([answer, valuesAt(ran, "env.LABEL")]).toEqual([
          { _tag: "Refused", reason: { _tag: "Blocked", by: [empty("src", "Label")] } },
          [],
        ])
      }),
    )
  })
})

describe("what changes while a run waits for a value that renders", () => {
  const waitingRun = Effect.gen(function* () {
    const rb = yield* opened(["src"])
    yield* shut
    yield* rb.set("src", { Name: "api" })
    const running = yield* Effect.forkChild(Effect.result(rb.run()))
    yield* settle
    expect([running.pollUnsafe(), ran]).toEqual([undefined, []])
    return { rb, running }
  })

  it("starts one run of the two asked of the same block", async () => {
    await withEngine(
      page(
        source(),
        '<Scripted id="gen" command="echo" env={{ LABEL: "{{ .outputs.src.Label }}" }} />',
      ),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingRun
        const second = yield* Effect.forkChild(rb.run())
        yield* settle
        const ends = yield* Deferred.make<void>()
        scriptEnds = ends
        yield* open
        expect(yield* Fiber.join(running)).toMatchObject({ success: { _tag: "Started" } })
        expect(yield* Fiber.join(second)).toEqual({
          _tag: "Refused",
          reason: { _tag: "AlreadyRunning" },
        })
        yield* Deferred.succeed(ends, undefined)
        yield* rb.ended()
        expect(valuesAt(ran, "env.LABEL")).toEqual(["API"])
      }),
    )
  })

  it("runs the newest value only, and waits no longer in all for a value that keeps changing", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingRun
        yield* rb.set("src", { Name: "bot" })
        yield* open
        expect(yield* Fiber.join(running)).toMatchObject({ success: { _tag: "Started" } })
        yield* rb.ended()
        expect(valuesAt(ran, BY_OUTPUT.key)).toEqual(["BOT"])

        ran.length = 0
        yield* shut
        yield* rb.set("src", { Name: "a" })
        const late = yield* Effect.forkChild(rb.run())
        yield* turns
        for (const name of ["b", "c", "d"]) {
          yield* TestClock.adjust(LIMITS.maxRenderWaitMillis / 4)
          yield* Effect.forkChild(
            rb.engine.setValues({ ...rb.target("src"), values: { Name: name } }),
          )
          yield* turns
          expect(late.pollUnsafe()).toBeUndefined()
        }
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis / 4)
        yield* turns
        expect(late.pollUnsafe()).toMatchObject({
          value: { _tag: "Refused", reason: { _tag: "Blocked", by: BY_OUTPUT.refused } },
        })
        expect(ran).toEqual([])
      }),
    )
  })

  it("runs nothing for a session closed in the wait, and the reopened one's run waits for the value itself", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingRun
        yield* rb.engine.closeSession({ session: rb.session })
        yield* rb.engine.resumeSession({ session: rb.session })
        yield* settle
        const again = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([again.pollUnsafe(), ran]).toEqual([undefined, []])
        yield* open
        expect((yield* Fiber.join(again))._tag).toBe("Started")
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
        expect(yield* Fiber.join(running)).toMatchObject({ failure: { _tag: "UnknownSession" } })
        yield* settle
        expect(valuesAt(ran, BY_OUTPUT.key)).toEqual(["API"])
      }),
    )
  })
})

describe("what stops an approved agent's run in its wait for a value that renders", () => {
  const change = (to: SettingsChange) =>
    Effect.flatMap(SettingsStore, (settings) => settings.change(to))

  for (const [name, stop] of [
    ["agent access turned off", change({ agentAccess: false })],
    ["instruction mode turned on", change({ instructionMode: true })],
  ] as const)
    it(`runs nothing after ${name}`, async () => {
      await withEngine(
        page(PW, BY_OUTPUT.runbook(true)),
        Effect.gen(function* () {
          const { approve } = yield* askedThenRendering(BY_OUTPUT)
          const approving = yield* Effect.forkChild(approve)
          yield* settle
          expect(approving.pollUnsafe()).toBeUndefined()
          yield* stop
          yield* open
          yield* Fiber.join(approving)
          yield* settle
          expect(ran).toEqual([])
        }),
        AGENTS,
      )
    })

  it("runs nothing after a denial", async () => {
    await withEngine(
      page(PW, BY_OUTPUT.runbook(true)),
      Effect.gen(function* () {
        const { rb, approve, approval } = yield* askedThenRendering(BY_OUTPUT)
        const approving = yield* Effect.forkChild(approve)
        yield* settle
        yield* rb.engine.resolveApproval({ session: rb.session, approval, approve: false })
        yield* open
        expect(yield* Fiber.join(approving)).toMatchObject({
          failure: { _tag: "UnknownApproval" },
        })
        yield* settle
        expect([yield* rb.resolved, ran]).toEqual([[false], []])
      }),
      AGENTS,
    )
  })
})
