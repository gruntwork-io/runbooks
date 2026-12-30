import { describe, expect, it } from "bun:test"
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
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
import type { IdentityKind, ReachStatus } from "../credential/provider.ts"
import { RenderError } from "../errors/index.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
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
import { SessionWork } from "./session.ts"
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
const folders: string[] = []
let making: Deferred.Deferred<void> | undefined
let stopped = 0
let settingsRead: { readonly gate: Deferred.Deferred<void>; before: number } | undefined
let scriptEnds: Deferred.Deferred<void> | undefined

const value: {
  gate: Deferred.Deferred<void> | undefined
  fail: boolean
  tooLong: boolean
} = { gate: undefined, fail: false, tooLong: false }

const renderer = Layer.succeed(BoilerplateRenderer, {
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
  effects: ["files", "process"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const seen = seenOf(reads)
      renderedFrom.push(seen)
      folders.push(into)
      const fs = yield* FileSystem
      if (making !== undefined)
        yield* Effect.onInterrupt(Deferred.await(making), () =>
          Effect.sync(() => {
            stopped += 1
          }),
        )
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
  provides: ["values"],
  effects: ["files", "process"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) => got.renderOutput!({}, reads, into),
  run: (_p, input) => got.run({}, input),
  instruction: () => [],
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
})

const inherits = defineTask({ ...ownGot, name: "Inherits", inheritsFields: true })

const scripted = defineTask({
  name: "Scripted",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ command: Schema.String, title: Schema.optionalKey(Schema.String) }),
  shown: { props: ["title"] },
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  scripts: { sources: () => [{ _tag: "Prop", prop: "command" }] },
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
  templates: { text: "boilerplate" },
  references: {},
  viewData: {
    schema: Schema.Struct({ seen: Schema.String }),
    does: "show what it reads",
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

const reachLogin = {
  ...TOY_REGISTRY.CloudLogin,
  name: "ReachLogin",
  props: Schema.Struct({
    tenants: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          role: Schema.String,
          id: Schema.optionalKey(Schema.String),
          optional: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    ),
  }),
  references: {},
  reach: {
    prop: "tenants",
    level: "account",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: (p: { readonly tenants?: ReadonlyArray<{ readonly role: string }> }) => p.tenants ?? [],
  },
} as never

const needy = defineTask({
  name: "Needy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  run: (_p, input) => scripted.run({ command: "" }, input),
  instruction: () => [],
})

const REGISTRY = {
  ...TOY_REGISTRY,
  ReachLogin: reachLogin,
  Needy: needy,
  Got: got,
  OwnGot: ownGot,
  Inherits: inherits,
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
  readonly database?: MemorySessionDatabase
  readonly machineLoginTargets?: "ignore"
}

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem | SettingsStore>,
  { settings = {}, providers = {}, calls = [], database, ...engine }: Options = {},
): Promise<A> => {
  for (const log of [ran, renderedFrom, written, previewed]) log.length = 0
  value.gate = undefined
  value.fail = false
  value.tooLong = false
  question = undefined
  asking = 0
  upstream = undefined
  folders.length = 0
  making = undefined
  stopped = 0
  settingsRead = undefined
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
          ...engine,
        }),
      ),
      Effect.provide(testCredentialProviders(providers, calls)),
      Effect.provide(heldSettings({ autoAccept: false, ...settings })),
      Effect.provide(testSessionStore(database === undefined ? {} : { database })),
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

/** The settings, of which one read waits at `settingsRead`'s gate, after `before` more. */
const heldSettings = (settings: SettingsChange) =>
  Layer.effect(
    SettingsStore,
    Effect.map(SettingsStore, (store) =>
      SettingsStore.of({
        ...store,
        get: Effect.suspend(() => {
          if (settingsRead === undefined || settingsRead.before-- > 0) return store.get
          const { gate } = settingsRead
          settingsRead = undefined
          return Effect.andThen(Deferred.await(gate), store.get)
        }),
      }),
    ),
  ).pipe(Layer.provide(testSettingsStore(settings)))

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

describe("an agent's request for a block that shows its env", () => {
  it("is withdrawn as soon as a value in it renders again, with nobody answering", async () => {
    await withEngine(
      page(
        PW,
        source(true),
        '<Scripted id="gen" command="echo" env={{ LABEL: "{{ .outputs.src.Label }}" }} />',
      ),
      Effect.gen(function* () {
        const { rb } = yield* askedThenRendering(BY_OUTPUT)
        expect([yield* rb.resolved, ran]).toEqual([[false], []])
      }),
      AGENTS,
    )
  })
})

const SIGN_IN_RENEWS_AT = 60_000
const EXPIRY_WARNING = 5 * 60_000
const gitAccount = { user: "web", expiresAt: 0 }

const renewingGit = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "token", label: "Token", fields: [] }],
    levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
    sources: [],
    requirements: [],
    names: ["GITHUB_TOKEN", "user"],
  },
  targets: () => Effect.succeed([{ id: "github.com", name: "GitHub" }]),
  signIn: () =>
    Stream.make({
      _tag: "SignedIn",
      identity: {
        principal: "me",
        kind: "user",
        method: "token",
        targets: { host: { id: "github.com", name: "GitHub" } },
      },
    }),
  env: Effect.sync(() => ({
    values: [
      {
        name: "user",
        value: Redacted.make(gitAccount.user),
        sensitive: false,
        to: ["output"],
        file: false,
      },
    ],
    expiresAt: Option.some(DateTime.makeUnsafe(gitAccount.expiresAt)),
  })),
})

const signedInPage = (
  block: string,
  reads = 'env={{ LABEL: "{{ .outputs.src.Label }}" }}',
  ...above: ReadonlyArray<string>
) =>
  page(
    '<Emit id="up" />',
    '<GitLogin id="git" form />',
    yaml('<Form id="src">', "</Form>", [
      ...field("Name", ['  default: "{{ .outputs.git.user }}"']),
      ...field("Label", [`  default: "${UPPER}"`]),
    ]),
    ...above,
    `<${block} id="gen" ${reads} />`,
  )

const signedIn = Effect.gen(function* () {
  gitAccount.user = "web"
  gitAccount.expiresAt = EXPIRY_WARNING + SIGN_IN_RENEWS_AT
  const rb = yield* opened()
  yield* rb.engine.actOnCredential({
    ...rb.target("git"),
    action: { _tag: "SignIn", method: "token", fields: {}, targets: { host: "github.com" } },
  })
  yield* settle
  yield* rb.run("src")
  yield* settle
  return rb
})

/** The sign-in renews with another user, whose label is still rendering. */
const renews = Effect.gen(function* () {
  yield* shut
  gitAccount.user = "api"
  gitAccount.expiresAt = EXPIRY_WARNING * 100
  yield* TestClock.setTime(SIGN_IN_RENEWS_AT)
  yield* settle
})

const roleFromSignIn = () =>
  signedInPage(
    "Got",
    'envFrom={["cloud"]}',
    `<ReachLogin id="cloud" tenants={[{ role: "billing", id: ${JSON.stringify(LABEL_ID)} }]} />`,
  )

const signedInToBoth = Effect.gen(function* () {
  const rb = yield* signedIn
  yield* rb.engine.actOnCredential({ ...rb.target("cloud"), action: { _tag: "Confirm" } })
  yield* settle
  return rb
})

describe("a sign-in that renews after a run was checked", () => {
  for (const [name, runbook, ready, key] of [
    ["by output", () => signedInPage("Got"), signedIn, "env.LABEL"],
    ["by inputsId", () => signedInPage("Got", 'inputsId={["src"]}'), signedIn, "Label"],
    ["by a role's id", roleFromSignIn, signedInToBoth, "env.TENANT_BILLING"],
  ] as const)
    it(`gives an approved run the value that was approved: ${name}`, async () => {
      const database = memorySessionDatabase()
      await withEngine(
        runbook(),
        Effect.gen(function* () {
          const rb = yield* ready
          yield* asAgent(rb.engine.confirmValues(rb.target("src")))
          yield* settle
          // A run that ends is saved with no session lock held, so an approval gets to its own save.
          const ending = yield* Deferred.make<void>()
          upstream = ending
          yield* rb.run("up")
          const asked = yield* asAgent(rb.run())
          if (asked._tag !== "AwaitingApproval") throw new Error(`Not asked: ${asked._tag}`)
          const saving = makeHold()
          database.holding.set("putSession", saving)
          database.holding.set("putEvent", saving)
          yield* Deferred.succeed(ending, undefined)
          yield* Deferred.await(saving.reached)
          const approving = yield* Effect.forkChild(
            rb.engine.resolveApproval({
              session: rb.session,
              approval: asked.approval,
              approve: true,
            }),
          )
          yield* eventually(rb.resolved, (resolved) => resolved.length > 0)
          expect([yield* rb.resolved, approving.pollUnsafe(), ran]).toEqual([[true], undefined, []])
          yield* renews
          database.holding.clear()
          yield* Deferred.succeed(saving.release, undefined)
          yield* Fiber.join(approving)
          yield* open
          yield* rb.ended()
          expect(valuesAt(ran, key)).toEqual(["WEB"])
        }),
        { ...AGENTS, providers: { git: renewingGit, cloud: reaching("user") }, database },
      )
    })

  it("gives a person's run the role's id that was checked", async () => {
    const database = memorySessionDatabase()
    await withEngine(
      roleFromSignIn(),
      Effect.gen(function* () {
        const rb = yield* signedInToBoth
        const saving = makeHold()
        database.holding.set("putSession", saving)
        database.holding.set("putEvent", saving)
        const running = yield* Effect.forkChild(rb.run())
        yield* Deferred.await(saving.reached)
        expect([running.pollUnsafe(), ran]).toEqual([undefined, []])
        yield* renews
        database.holding.clear()
        yield* Deferred.succeed(saving.release, undefined)
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        yield* rb.ended()
        expect(valuesAt(ran, "env.TENANT_BILLING")).toEqual(["WEB"])
      }),
      { providers: { git: renewingGit, cloud: reaching("user") }, database },
    )
  })

  it("refuses a person's run that was still checking its question", async () => {
    await withEngine(
      signedInPage("Waits"),
      Effect.gen(function* () {
        const rb = yield* signedIn
        const asked = yield* Deferred.make<void>()
        question = asked
        // Near the renewal, so the question isn't given up on before it.
        yield* TestClock.setTime(SIGN_IN_RENEWS_AT - 1_000)
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([asking, running.pollUnsafe()]).toEqual([1, undefined])
        yield* renews
        yield* Deferred.succeed(asked, undefined)
        expect([yield* Fiber.join(running), ran]).toEqual([
          { _tag: "Refused", reason: { _tag: "Blocked", by: [empty("src", "Label")] } },
          [],
        ])
      }),
      { providers: { git: renewingGit }, database: memorySessionDatabase() },
    )
  })
})

const reaching =
  (kind: IdentityKind, status: ReachStatus = "reachable") =>
  (): ScriptedProvider => ({
    info: {
      methods: [{ name: "sso", label: "SSO", fields: [] }],
      levels: [{ name: "account", label: "Account", chosen: "afterSignIn", reach: true }],
      sources: [],
      requirements: [],
      names: ["CLOUD_TOKEN"],
    },
    detect: () =>
      Effect.succeed(
        Option.some({
          identity: {
            principal: "me",
            kind,
            method: "sso",
            targets: { account: { id: "own", name: "own" } },
          },
          source: "env",
        }),
      ),
    env: Effect.succeed({ values: [], expiresAt: Option.none() }),
    reach: (_level, ids) => Effect.succeed(ids.map((id) => ({ id, status }))),
  })

const LABEL_ID = "{{ .outputs.src.Label }}"

const needsRole = (optional: boolean, id = LABEL_ID, needed = "billing") =>
  page(
    source(),
    `<ReachLogin id="cloud" tenants={[{ role: "billing", id: ${JSON.stringify(id)}, optional: ${optional} }, { role: "audit", id: "fixed" }]} />`,
    `<Needy id="gen" envFrom={[{ id: "cloud", tenants: ["${needed}"] }]} />`,
  )

const rolesConfirmed = Effect.fnUntraced(function* (...signIns: ReadonlyArray<string>) {
  const rb = yield* opened(["src"])
  for (const signIn of signIns)
    yield* rb.engine.actOnCredential({ ...rb.target(signIn), action: { _tag: "Confirm" } })
  yield* settle
  expect((yield* rb.run())._tag).toBe("Started")
  yield* rb.ended()
  ran.length = 0
  return rb
})

const rolesReady = Effect.fnUntraced(function* (...signIns: ReadonlyArray<string>) {
  const rb = yield* rolesConfirmed(...signIns)
  yield* shut
  yield* rb.set("src", { Name: "api" })
  // A sign-in reads submitted values: Submit again, which goes past a render that hasn't ended.
  const submitted = yield* Effect.forkChild(rb.run("src"))
  yield* turns
  yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
  yield* Fiber.join(submitted)
  yield* settle
  return rb
})

describe("a run that needs a role whose id renders", () => {
  it("starts at once over an edit the sign-in doesn't read: not submitted yet", async () => {
    await withEngine(
      needsRole(false),
      Effect.gen(function* () {
        const rb = yield* rolesConfirmed("cloud")
        yield* shut
        yield* rb.set("src", { Name: "api" })
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([running.pollUnsafe() !== undefined, ran.length]).toEqual([true, 1])
      }),
      { providers: { cloud: reaching("user") } },
    )
  })

  it("waits for the submitted field, over an edit not submitted since, and starts with it", async () => {
    await withEngine(
      needsRole(false),
      Effect.gen(function* () {
        const rb = yield* rolesReady("cloud")
        yield* rb.set("src", { Label: "typed" })
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([running.pollUnsafe(), ran]).toEqual([undefined, []])
        yield* open
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        yield* rb.ended()
        expect(valuesAt(ran, "env.TENANT_BILLING")).toEqual(["API"])
      }),
      { providers: { cloud: reaching("user") } },
    )
  })

  it("waits for the id of a role of its second sign-in", async () => {
    await withEngine(
      page(
        source(),
        '<ReachLogin id="first" tenants={[{ role: "audit", id: "fixed" }]} />',
        `<ReachLogin id="cloud" tenants={[{ role: "billing", id: ${JSON.stringify(LABEL_ID)} }]} />`,
        '<Needy id="gen" envFrom={[{ id: "first", tenants: ["audit"] }, { id: "cloud", tenants: ["billing"] }]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* rolesReady("first", "cloud")
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        expect([running.pollUnsafe(), ran]).toEqual([undefined, []])
        yield* open
        expect([(yield* Fiber.join(running))._tag, ran.length]).toEqual(["Started", 1])
      }),
      { providers: { cloud: reaching("user") } },
    )
  })

  for (const [optional, kind] of [
    [false, "user"],
    [true, "user"],
    [false, "servicePrincipal"],
    [true, "servicePrincipal"],
  ] as const) {
    it(`waits, then starts, optional ${optional}, for a ${kind}`, async () => {
      await withEngine(
        needsRole(optional),
        Effect.gen(function* () {
          const rb = yield* rolesReady("cloud")
          const running = yield* Effect.forkChild(rb.run())
          yield* settle
          expect([running.pollUnsafe(), ran]).toEqual([undefined, []])
          yield* open
          expect([(yield* Fiber.join(running))._tag, ran.length]).toEqual(["Started", 1])
        }),
        { providers: { cloud: reaching(kind) }, machineLoginTargets: "ignore" },
      )
    })

    it(`is refused past the wait, naming the field, optional ${optional}, for a ${kind}`, async () => {
      await withEngine(
        needsRole(optional),
        Effect.gen(function* () {
          const rb = yield* rolesReady("cloud")
          const running = yield* Effect.forkChild(rb.run())
          yield* turns
          yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
          expect([yield* Fiber.join(running), ran]).toEqual([
            { _tag: "Refused", reason: { _tag: "Blocked", by: [empty("src", "Label")] } },
            [],
          ])
        }),
        { providers: { cloud: reaching(kind) }, machineLoginTargets: "ignore" },
      )
    })
  }

  for (const [name, runbook, kind] of [
    ["another role", needsRole(false, LABEL_ID, "audit"), "user"],
    [
      "a role whose id reads it only in an arm not taken",
      needsRole(
        false,
        '{{ if eq .outputs.src.Other "o" }}fixed{{ else }}{{ .outputs.src.Label }}{{ end }}',
      ),
      "user",
    ],
  ] as const)
    it(`starts at once: ${name}`, async () => {
      await withEngine(
        runbook,
        Effect.gen(function* () {
          const rb = yield* rolesReady("cloud")
          const running = yield* Effect.forkChild(rb.run())
          yield* settle
          expect([running.pollUnsafe() !== undefined, ran.length]).toEqual([true, 1])
        }),
        { providers: { cloud: reaching(kind) }, machineLoginTargets: "ignore" },
      )
    })
})

describe("a run that needs a role the sign-in can't reach, where a machine login's targets are ignored", () => {
  const pressed = async (kind: IdentityKind, options: Options) => {
    let result: unknown
    await withEngine(
      needsRole(false, "111"),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* rb.engine.actOnCredential({ ...rb.target("cloud"), action: { _tag: "Confirm" } })
        yield* settle
        result = yield* rb.run()
      }),
      { ...options, providers: { cloud: reaching(kind, "noAccess") } },
    )
    return result
  }

  const refused = {
    _tag: "Refused",
    reason: {
      _tag: "Blocked",
      by: [
        {
          _tag: "TargetUnreachable",
          block: blockId("cloud"),
          role: "billing",
          noun: "tenant",
          why: "which the sign-in has no access to",
        },
      ],
    },
  }

  it.each(["servicePrincipal", "serviceAccount", "role"] as const)(
    "starts for a %s",
    async (kind) => {
      expect(await pressed(kind, { machineLoginTargets: "ignore" })).toMatchObject({
        _tag: "Started",
      })
    },
  )

  it("is refused for a user, whose login can sign in to the target", async () => {
    expect(await pressed("user", { machineLoginTargets: "ignore" })).toEqual(refused)
  })

  it("is refused for a machine login where the targets are checked", async () => {
    expect(await pressed("serviceAccount", {})).toEqual(refused)
  })
})

describe("what a step that needs tenants is blocked by", () => {
  const FROM_SETUP = "{{ .outputs.setup.v }}"
  const SETUP = '<Run id="setup" outputs={["v"]} />'

  const signIn = (id: string, tenants: Readonly<Record<string, string>>) => {
    const listed = Object.entries(tenants).map(([role, tenant]) => ({ role, id: tenant }))
    return `<ReachLogin id="${id}" tenants={${JSON.stringify(listed)}} />`
  }

  const blockedBy = async (
    runbook: string,
    signIns: ReadonlyArray<string>,
    status: ReachStatus,
  ) => {
    let result: unknown
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened()
        for (const id of signIns)
          yield* rb.engine.actOnCredential({ ...rb.target(id), action: { _tag: "Confirm" } })
        yield* settle
        const found = yield* rb.block()
        result = "status" in found ? found.status : undefined
      }),
      {
        providers: Object.fromEntries(signIns.map((id) => [id, reaching("user", status)])),
      },
    )
    return result
  }

  const setup = { _tag: "WaitingFor", block: blockId("setup"), capability: "run" }

  it("names the block that a form's output waits for, when an id reads that output", async () => {
    await withEngine(
      page(
        SETUP,
        yaml('<Form id="src">', "</Form>", field("Name", [`  default: "${FROM_SETUP}"`])),
        signIn("cloud", { billing: "{{ .outputs.src.Name }}" }),
        '<Needy id="gen" envFrom={[{ id: "cloud", tenants: ["billing"] }]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* rb.engine.actOnCredential({ ...rb.target("cloud"), action: { _tag: "Confirm" } })
        yield* settle
        expect((yield* rb.block()) as object).toMatchObject({
          status: { _tag: "Blocked", by: [setup] },
        })
      }),
      { providers: { cloud: reaching("user") } },
    )
  })

  it("lists a block once that two ids of one sign-in read", async () => {
    const runbook = page(
      SETUP,
      signIn("cloud", { billing: FROM_SETUP, audit: FROM_SETUP }),
      '<Needy id="gen" envFrom={[{ id: "cloud", tenants: ["billing", "audit"] }]} />',
    )
    expect(await blockedBy(runbook, ["cloud"], "reachable")).toEqual({
      _tag: "Blocked",
      by: [setup],
    })
  })

  it("lists a block once that the ids of two sign-ins read", async () => {
    const runbook = page(
      SETUP,
      signIn("first", { audit: FROM_SETUP }),
      signIn("cloud", { billing: FROM_SETUP }),
      '<Needy id="gen" envFrom={[{ id: "first", tenants: ["audit"] }, { id: "cloud", tenants: ["billing"] }]} />',
    )
    expect(await blockedBy(runbook, ["first", "cloud"], "reachable")).toEqual({
      _tag: "Blocked",
      by: [setup],
    })
  })

  it("lists each tenant of one sign-in it can't reach, in the order the step names them", async () => {
    const runbook = page(
      signIn("cloud", { billing: "111", audit: "222" }),
      '<Needy id="gen" envFrom={[{ id: "cloud", tenants: ["audit", "billing"] }]} />',
    )
    const unreached = {
      _tag: "TargetUnreachable",
      block: blockId("cloud"),
      noun: "tenant",
      why: "which the sign-in has no access to",
    }
    expect(await blockedBy(runbook, ["cloud"], "noAccess")).toEqual({
      _tag: "Blocked",
      by: [
        { ...unreached, role: "audit" },
        { ...unreached, role: "billing" },
      ],
    })
  })

  it("lists a block it waits for in two ways once for each", async () => {
    const runbook = page(
      SETUP,
      signIn("cloud", { billing: FROM_SETUP }),
      '<Needy id="gen" envFrom={["setup", { id: "cloud", tenants: ["billing"] }]} />',
    )
    expect(await blockedBy(runbook, ["cloud"], "reachable")).toEqual({
      _tag: "Blocked",
      by: [{ ...setup, capability: "env" }, setup],
    })
  })
})

describe("a run that reads a form nobody has submitted, while a field of it renders", () => {
  const LATE = yaml('<Form id="late">', "</Form>", nameAndLabel(false))

  it("is refused at once, as when nothing renders", async () => {
    await withEngine(
      page(LATE, reader("{{ .outputs.late.Label }}")),
      Effect.gen(function* () {
        const rb = yield* opened([], shut)
        const running = yield* Effect.forkChild(rb.run())
        yield* turns
        expect(running.pollUnsafe()).toMatchObject({
          value: {
            _tag: "Refused",
            reason: {
              _tag: "Blocked",
              by: [{ _tag: "WaitingFor", block: "late", capability: "run" }],
            },
          },
        })
      }),
    )
  })

  it("is refused at once over a role id that reads it", async () => {
    await withEngine(
      needsRole(true),
      Effect.gen(function* () {
        const rb = yield* opened([], shut)
        yield* rb.engine.actOnCredential({ ...rb.target("cloud"), action: { _tag: "Confirm" } })
        yield* settle
        const running = yield* Effect.forkChild(rb.run())
        yield* turns
        expect(running.pollUnsafe()).toMatchObject({
          value: {
            _tag: "Refused",
            reason: {
              _tag: "Blocked",
              by: [{ _tag: "WaitingFor", block: "src", capability: "run" }],
            },
          },
        })
      }),
      { providers: { cloud: reaching("user") } },
    )
  })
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
    name: "a condition on a form not submitted yet, whose output nothing gives",
    runbook: page(
      source(),
      yaml('<Form id="late">', "</Form>", [
        ...field("Name", ['  default: "{{ .outputs.src.Name }}"']),
        ...field("Label", [`  default: "${UPPER}"`]),
      ]),
      '<When of="late" key="Label" is={["WEB"]}>',
      reader("fixed"),
      "</When>",
    ),
    forms: ["src"],
    env: "fixed",
  },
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

describe("a run pressed with the version drawn before a value two steps away changed", () => {
  const BETWEEN = [
    ["a form", MID, ["src", "mid"]],
    ["a task that has a form", yaml('<OwnGot id="mid">', "</OwnGot>", PATH_FIELD), ["src"]],
  ] as const

  for (const [name, between, forms] of BETWEEN)
    it(`is refused NextRunChanged, and nothing runs: through ${name}`, async () => {
      await withEngine(
        page(
          source(),
          between,
          '<Scripted id="gen" command="echo {{ .inputs.Path }}" inputsId={["mid"]} />',
        ),
        Effect.gen(function* () {
          const rb = yield* opened(forms)
          const drawn = (yield* rb.shown("gen"))!.nextRun!.version
          yield* rb.set("src", { Name: "api" })
          const answer = yield* rb.engine.runBlock({ ...rb.target("gen"), nextRunVersion: drawn })
          yield* settle
          expect([answer, ran]).toEqual([
            { _tag: "Refused", reason: { _tag: "NextRunChanged" } },
            [],
          ])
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

  it("never signs in by the arm that a value not there yet would take", async () => {
    calls.length = 0
    await withEngine(
      RUNBOOK_TEXT.replace(
        'account="{{ .outputs.src.Label }}"',
        'account="{{ if .outputs.src.Label }}full{{ else }}blank{{ end }}"',
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["base", "src"])
        yield* shut
        yield* rb.set("base", { Name: "api" })
        yield* rb.run("base")
        yield* settle
        yield* open
        yield* settle
        expect(new Set([...accounts(), ...selected()])).toEqual(new Set(["full"]))
      }),
      { providers: { cloud }, calls },
    )
  })

  const BLANK = `<CloudLogin id="gen" region="{{ .outputs.src.Blank }}" note="{{ .outputs.src.Label }}" />`
  const draftRenders = (login: string) =>
    withEngine(
      page(
        yaml('<Form id="src">', "</Form>", [...nameAndLabel(false), ...field("Blank", [])]),
        login,
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* shut
        yield* rb.set("src", { Name: "api" })
        return asCredential(yield* rb.block()).status
      }),
      { providers: { cloud }, calls },
    )

  it("has the error of its submitted values, not Blocked, while only a draft renders", async () => {
    expect(await draftRenders(BLANK)).toMatchObject({ _tag: "Failed" })
  })

  it("is Blocked while the draft its show condition reads renders", async () => {
    expect(
      await draftRenders(
        `<When id="cond" of="src" key="Label" is={["WEB"]}>\n\n${BLANK}\n\n</When>`,
      ),
    ).toEqual({ _tag: "Blocked", by: [empty("src", "Label")] })
  })
})

describe("the work a value's render makes", () => {
  const readsWhileItRenders = async (readers: number) => {
    let reads = 0
    await withEngine(
      page(
        yaml('<Form id="base">', "</Form>", field("Name", ["  default: web"])),
        yaml('<Form id="src">', "</Form>", [
          ...field("Name", ['  default: "{{ .outputs.base.Name }}"']),
          ...field("Label", [`  default: "${UPPER}"`]),
        ]),
        ...Array.from(
          { length: readers },
          (_, at) =>
            `<Scripted id="r${at}" command="echo" env={{ LABEL: "{{ .outputs.src.Label }}" }} />`,
        ),
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["base", "src"])
        yield* shut
        reads = 0
        yield* rb.set("base", { Name: "api" })
        expect(reads).toBeGreaterThan(0)
      }).pipe(
        Effect.provideService(SessionWork, {
          ...SessionWork.defaultValue(),
          read: () => {
            reads++
          },
        }),
      ),
    )
    return reads
  }

  it("doesn't grow with the number of blocks that read the value", async () => {
    expect(await readsWhileItRenders(40)).toBeLessThan(2 * (await readsWhileItRenders(5)))
  })
})

describe("a run stopped while it waits for a value that renders", () => {
  const OWN = WAYS.find((way) => way.changed === "gen")!
  const OTHER = '<Scripted id="other" command="echo" />'

  const waitingIn = (way: Way, block = "gen") =>
    Effect.gen(function* () {
      const rb = yield* opened(way.forms)
      yield* shut
      yield* rb.set(way.changed, { Name: "api" })
      const running = yield* Effect.forkChild(rb.run(block))
      yield* turns
      expect(running.pollUnsafe()).toBeUndefined()
      return { rb, running }
    })

  const refused = (by: ReadonlyArray<Blocker>) => ({
    value: { _tag: "Refused", reason: { _tag: "Blocked", by } },
  })

  for (const way of [BY_OUTPUT, BY_INPUTS_ID, OWN])
    for (const command of ["cancelBlock", "resetBlock"] as const)
      it(`ends at once and never starts, ${command}: ${way.name}`, async () => {
        await withEngine(
          way.runbook(),
          Effect.gen(function* () {
            const { rb, running } = yield* waitingIn(way)
            const answer = yield* rb.engine[command](rb.target("gen"))
            yield* turns
            const ended = running.pollUnsafe()
            expect<unknown>(answer).toBe(command === "cancelBlock" ? "cancelled" : "reset")
            expect(ended).toMatchObject(refused(way.refused))
            yield* open
            yield* settle
            expect(ran).toEqual([])
            expect((yield* rb.run())._tag).toBe("Started")
          }),
        )
      })

  it("says what it was waiting for, to each run of the block", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingIn(BY_OUTPUT)
        const second = yield* Effect.forkChild(rb.run())
        yield* turns
        expect(yield* rb.engine.cancelBlock(rb.target("gen"))).toBe("cancelled")
        yield* turns
        expect([running.pollUnsafe(), second.pollUnsafe()]).toMatchObject([
          refused(BY_OUTPUT.refused),
          refused(BY_OUTPUT.refused),
        ])
      }),
    )
  })

  it("is a Submit, ended by the form's Reset", async () => {
    await withEngine(
      yaml('<Form id="gen">', "</Form>", nameAndLabel(false)),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingIn({ ...OWN, forms: [] })
        yield* rb.engine.resetBlock(rb.target("gen"))
        yield* turns
        expect(running.pollUnsafe()).toMatchObject(refused([empty("gen", "Label")]))
        yield* open
        yield* settle
        expect(yield* rb.block()).toMatchObject({ status: { _tag: "Idle" } })
      }),
    )
  })

  it("never starts, its wait over and itself queued behind the Stop", async () => {
    await withEngine(
      page(BY_OUTPUT.runbook(), '<Waits id="held" />'),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingIn(BY_OUTPUT)
        const release = yield* Deferred.make<void>()
        question = release
        yield* Effect.forkChild(rb.run("held"))
        yield* settle
        expect(asking).toBe(1)
        const stopping = yield* Effect.forkChild(rb.engine.cancelBlock(rb.target("gen")))
        yield* turns
        yield* open
        yield* settle
        expect([stopping.pollUnsafe(), running.pollUnsafe()]).toEqual([undefined, undefined])
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(stopping)).toBe("cancelled")
        expect(yield* Fiber.join(running)).toMatchObject({ _tag: "Refused" })
        yield* rb.ended("held")
        expect(valuesAt(ran, BY_OUTPUT.key)).toEqual([undefined])
      }),
    )
  })

  it("goes on waiting over a Stop or a Reset of another block", async () => {
    await withEngine(
      page(BY_OUTPUT.runbook(), OTHER),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingIn(BY_OUTPUT)
        expect(yield* rb.engine.cancelBlock(rb.target("other"))).toBe("notRunning")
        yield* rb.engine.resetBlock(rb.target("other"))
        yield* turns
        expect(running.pollUnsafe()).toBeUndefined()
        yield* open
        expect((yield* Fiber.join(running))._tag).toBe("Started")
      }),
    )
  })

  for (const command of ["cancelBlock", "resetBlock"] as const)
    it(`goes on over an agent's ${command}, which ends what the agent asked to run`, async () => {
      await withEngine(
        BY_OUTPUT.runbook(),
        Effect.gen(function* () {
          const { rb, running } = yield* waitingIn(BY_OUTPUT)
          const agents = yield* Effect.forkChild(asAgent(rb.run()))
          yield* turns
          expect(agents.pollUnsafe()).toBeUndefined()
          yield* asAgent(rb.engine[command](rb.target("gen")))
          yield* turns
          expect(agents.pollUnsafe()).toMatchObject(refused(BY_OUTPUT.refused))
          const answer: unknown = yield* asAgent(rb.engine[command](rb.target("gen")))
          yield* turns
          expect([answer, running.pollUnsafe()]).toMatchObject([
            { _tag: "AwaitingApproval" },
            undefined,
          ])
          yield* open
          expect((yield* Fiber.join(running))._tag).toBe("Started")
        }),
        AGENTS,
      )
    })

  const SCRIPT = page(
    source(),
    '<Scripted id="gen" command="echo" env={{ LABEL: "{{ .outputs.src.Label }}" }} />',
  )

  const askedToStop = (command: "cancelBlock" | "resetBlock") =>
    Effect.gen(function* () {
      const { rb, running } = yield* waitingIn(BY_OUTPUT)
      scriptEnds = yield* Deferred.make<void>()
      const asked = yield* asAgent(rb.engine[command](rb.target("gen")))
      if (typeof asked === "string" || asked._tag !== "AwaitingApproval")
        throw new Error(`Not asked: ${JSON.stringify(asked)}`)
      const { approval } = asked
      const resolve = (approve: boolean) =>
        Effect.andThen(
          rb.engine.resolveApproval({ session: rb.session, approval, approve }),
          settle,
        )
      return { rb, running, resolve }
    })

  for (const command of ["cancelBlock", "resetBlock"] as const) {
    const status = command === "cancelBlock" ? "Failed" : "Idle"

    it(`ends and never starts once the person approves an agent's ${command}`, async () => {
      await withEngine(
        SCRIPT,
        Effect.gen(function* () {
          const { rb, running, resolve } = yield* askedToStop(command)
          yield* resolve(true)
          expect(running.pollUnsafe()).toMatchObject(refused(BY_OUTPUT.refused))
          yield* open
          yield* settle
          expect([yield* rb.resolved, ran.length]).toEqual([[true], 0])
        }),
        AGENTS,
      )
    })

    it(`is stopped by an agent's ${command} approved once it has started`, async () => {
      await withEngine(
        SCRIPT,
        Effect.gen(function* () {
          const { rb, running, resolve } = yield* askedToStop(command)
          yield* open
          expect((yield* Fiber.join(running))._tag).toBe("Started")
          yield* settle
          expect(yield* rb.block()).toMatchObject({ status: { _tag: "Running" } })
          yield* resolve(true)
          expect(yield* rb.block()).toMatchObject({ status: { _tag: status } })
          expect(yield* rb.resolved).toEqual([true])
        }),
        AGENTS,
      )
    })

    it(`goes on to run once the person denies an agent's ${command}`, async () => {
      await withEngine(
        SCRIPT,
        Effect.gen(function* () {
          const { rb, running, resolve } = yield* askedToStop(command)
          yield* resolve(false)
          expect(running.pollUnsafe()).toBeUndefined()
          yield* open
          expect((yield* Fiber.join(running))._tag).toBe("Started")
          yield* settle
          expect(yield* rb.block()).toMatchObject({ status: { _tag: "Running" } })
        }),
        AGENTS,
      )
    })

    it(`withdraws an agent's ${command} when the run it asks about is refused`, async () => {
      await withEngine(
        SCRIPT,
        Effect.gen(function* () {
          const rb = yield* opened(["src"])
          yield* shut
          yield* rb.set("src", { Name: "api" })
          const nextRunVersion = (yield* rb.shown("gen"))!.nextRun!.version
          const running = yield* Effect.forkChild(
            rb.engine.runBlock({ ...rb.target("gen"), nextRunVersion }),
          )
          yield* turns
          yield* asAgent(rb.engine[command](rb.target("gen")))
          yield* open
          yield* settle
          expect(running.pollUnsafe()).toMatchObject({
            value: { _tag: "Refused", reason: { _tag: "NextRunChanged" } },
          })
          expect(yield* rb.resolved).toEqual([false])
        }),
        AGENTS,
      )
    })
  }

  const submitAskedToReset = Effect.gen(function* () {
    const { rb, running } = yield* waitingIn({ ...OWN, forms: [] })
    const asked = yield* asAgent(rb.engine.resetBlock(rb.target("gen")))
    if (typeof asked === "string" || asked._tag !== "AwaitingApproval")
      throw new Error(`Not asked: ${JSON.stringify(asked)}`)
    const { approval } = asked
    const resolve = (approve: boolean) =>
      Effect.andThen(rb.engine.resolveApproval({ session: rb.session, approval, approve }), settle)
    return { rb, running, resolve }
  })

  const FORM = yaml('<Form id="gen">', "</Form>", nameAndLabel(false))

  it("is a Submit, never made once the person approves an agent's reset", async () => {
    await withEngine(
      FORM,
      Effect.gen(function* () {
        const { rb, running, resolve } = yield* submitAskedToReset
        yield* resolve(true)
        expect(running.pollUnsafe()).toMatchObject(refused([empty("gen", "Label")]))
        yield* open
        yield* settle
        expect(yield* rb.block()).toMatchObject({ status: { _tag: "Idle" } })
      }),
      AGENTS,
    )
  })

  it("is a Submit, reset by an agent's reset approved once it is made", async () => {
    await withEngine(
      FORM,
      Effect.gen(function* () {
        const { rb, running, resolve } = yield* submitAskedToReset
        yield* open
        expect((yield* Fiber.join(running))._tag).toBe("Submitted")
        yield* settle
        expect(yield* rb.block()).toMatchObject({ status: { _tag: "Done" } })
        yield* resolve(true)
        expect(yield* rb.block()).toMatchObject({ status: { _tag: "Idle" } })
        expect(yield* rb.resolved).toEqual([true])
      }),
      AGENTS,
    )
  })

  it("is a Submit, made once the person denies an agent's reset", async () => {
    await withEngine(
      FORM,
      Effect.gen(function* () {
        const { running, resolve } = yield* submitAskedToReset
        yield* resolve(false)
        expect(running.pollUnsafe()).toBeUndefined()
        yield* open
        expect((yield* Fiber.join(running))._tag).toBe("Submitted")
      }),
      AGENTS,
    )
  })

  it("ends when the person approves an agent's reset, and never starts", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const rb = yield* opened(BY_OUTPUT.forms)
        yield* rb.run()
        yield* rb.ended()
        const asked = yield* asAgent(rb.engine.resetBlock(rb.target("gen")))
        if (typeof asked === "string" || asked._tag !== "AwaitingApproval")
          throw new Error(`Not asked: ${JSON.stringify(asked)}`)
        yield* shut
        yield* rb.set(BY_OUTPUT.changed, { Name: "api" })
        const running = yield* Effect.forkChild(rb.run())
        yield* turns
        expect(running.pollUnsafe()).toBeUndefined()
        const { approval } = asked
        yield* rb.engine.resolveApproval({ session: rb.session, approval, approve: true })
        yield* turns
        expect(running.pollUnsafe()).toMatchObject(refused(BY_OUTPUT.refused))
        yield* open
        yield* settle
        expect([yield* rb.resolved, ran.length]).toEqual([[true], 1])
      }),
      AGENTS,
    )
  })

  it("leaves nothing to stop once it is interrupted", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingIn(BY_OUTPUT)
        yield* Fiber.interrupt(running)
        expect(yield* rb.engine.cancelBlock(rb.target("gen"))).toBe("notRunning")
      }),
    )
  })
})

const choiceOf = (rest: ReadonlyArray<string>) => [
  "- name: Choice",
  "  type: enum",
  "  options: { _tag: FromOutput, block: src, output: Label }",
  ...rest,
]

const answered = (rb: Effect.Success<ReturnType<typeof opened>>, block = "gen") =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(rb.run(block))
    yield* settle
    return running.pollUnsafe() !== undefined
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

  it("starts one run of the two, also when the first script ends at once", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingRun
        const second = yield* Effect.forkChild(rb.run())
        yield* settle
        yield* open
        expect(yield* Fiber.join(running)).toMatchObject({ success: { _tag: "Started" } })
        expect(yield* Fiber.join(second)).toEqual({
          _tag: "Refused",
          reason: { _tag: "AlreadyRunning" },
        })
        yield* settle
        expect(valuesAt(ran, BY_OUTPUT.key)).toEqual(["API"])
      }),
    )
  })

  it("refuses a run whose value was entered anew in the wait, runs the newest value when asked again, and waits no longer in all for a value that keeps changing", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const { rb, running } = yield* waitingRun
        yield* asAgent(rb.set("src", { Name: "bot" }))
        yield* open
        expect(yield* Fiber.join(running)).toMatchObject({
          success: { _tag: "Refused", reason: { _tag: "ValueChanged" } },
        })
        expect(ran).toEqual([])
        expect((yield* rb.run())._tag).toBe("Started")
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
            asAgent(rb.engine.setValues({ ...rb.target("src"), values: { Name: name } })),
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

  it("starts the approved run, and not the person's run of the block that waits after it", async () => {
    await withEngine(
      page(PW, BY_OUTPUT.runbook(true)),
      Effect.gen(function* () {
        const { rb, approve } = yield* askedThenRendering(BY_OUTPUT)
        const approving = yield* Effect.forkChild(approve)
        yield* settle
        const running = yield* Effect.forkChild(rb.run())
        yield* settle
        yield* open
        expect(yield* Fiber.join(approving)).toMatchObject({ _tag: "Success" })
        expect(yield* Fiber.join(running)).toEqual({
          _tag: "Refused",
          reason: { _tag: "AlreadyRunning" },
        })
        yield* settle
        expect(valuesAt(ran, BY_OUTPUT.key)).toEqual([BY_OUTPUT.before])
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

describe("a block that doesn't need the value that renders", () => {
  it("is submitted at once: a form with a literal typed over the field that read it", async () => {
    await withEngine(
      page(source(), MID),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* rb.set("mid", { Path: "literal" })
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect(yield* answered(rb, "mid")).toBe(true)
      }),
    )
  })

  it("runs at once: a block shown by another output of the same form", async () => {
    await withEngine(
      page(
        source(),
        '<When id="cond" of="src" key="Other" is={["o"]}>\n\n<Got id="gen" />\n\n</When>',
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect([yield* answered(rb), ran.length]).toEqual([true, 1])
      }),
    )
  })

  it("runs at once: a hidden field's options come from it", async () => {
    await withEngine(
      page(
        source(),
        yaml('<Form id="mid">', "</Form>", [
          ...field("Kind", ["  default: plain"]),
          ...choiceOf(["  showWhen: { Kind: [picked] }"]),
        ]),
        '<Got id="gen" inputsId={["mid"]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src", "mid"])
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect([yield* answered(rb), valuesAt(ran, "Kind")]).toEqual([true, ["plain"]])
      }),
    )
  })
})

describe("a run that waited for two forms with a field of the same name", () => {
  it("is refused naming the field in each form", async () => {
    await withEngine(
      page(
        source(),
        yaml('<Form id="two">', "</Form>", nameAndLabel(false)),
        reader("{{ .outputs.src.Label }}{{ .outputs.two.Label }}"),
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src", "two"])
        yield* shut
        yield* rb.set("src", { Name: "api" })
        yield* rb.set("two", { Name: "api" })
        const running = yield* Effect.forkChild(rb.run())
        yield* turns
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
        const answer = yield* Fiber.join(running)
        expect(
          answer._tag === "Refused" && answer.reason._tag === "Blocked"
            ? sorted(answer.reason.by)
            : answer,
        ).toEqual([empty("src", "Label"), empty("two", "Label")])
      }),
    )
  })
})

describe("an agent's run of a value of its own that renders past the wait, reading a form nobody submitted", () => {
  it("is refused, naming the field that renders", async () => {
    await withEngine(
      page(
        yaml('<Form id="plain">', "</Form>", field("Plain", ["  default: p"])),
        yaml('<OwnGot id="gen" inputsId={["plain"]}>', "</OwnGot>", nameAndLabel(false)),
      ),
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* shut
        yield* rb.set("gen", { Name: "api" })
        const running = yield* Effect.forkChild(asAgent(rb.run()))
        yield* turns
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
        expect(yield* Fiber.join(running)).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [empty("gen", "Label")] },
        })
      }),
      { settings: { agentAccess: true, confirmAgentRuns: false } },
    )
  })
})

describe("a value computed from an output that renders", () => {
  it("renders too, and a run waits for it", async () => {
    await withEngine(
      page(
        source(),
        yaml(
          '<OwnGot id="gen">',
          "</OwnGot>",
          field("Path", ['  default: "{{ .outputs.src.Label | lower }}"']),
        ),
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* shut
        yield* rb.set("src", { Name: "api" })
        const path = Effect.map(rb.block(), (view) => {
          const found = asTask(view).fields?.find(({ name }) => name === "Path")
          return { error: found?.error, unresolved: found?.unresolved }
        })
        expect([yield* path, yield* answered(rb), ran.length]).toEqual([
          { error: undefined, unresolved: [] },
          false,
          0,
        ])
      }),
    )
  })
})

describe("the next files of a value that renders while the last ones are held or made", () => {
  const ready = Effect.gen(function* () {
    const rb = yield* opened(["src"])
    yield* rb.run()
    yield* rb.ended()
    yield* settle
    return rb
  })

  it("are let go: their folder is there no more", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const rb = yield* ready
        const fs = yield* FileSystem
        yield* rb.set("src", { Name: "api" })
        yield* eventually(rb.nextFiles, (state) => state?._tag === "Rendered")
        yield* shut
        yield* rb.set("src", { Name: "third" })
        expect(yield* Effect.filter(folders, (folder) => fs.exists(folder))).toEqual([])
      }),
    )
  })

  it("stop being made", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const rb = yield* ready
        making = yield* Deferred.make<void>()
        yield* rb.set("src", { Name: "api" })
        yield* eventually(
          Effect.sync(() => valuesAt(renderedFrom, "src.Label")),
          (seen) => seen.includes("API"),
        )
        yield* shut
        yield* rb.set("src", { Name: "third" })
        expect(stopped).toBe(1)
      }),
    )
  })

  it("are none in instruction mode", async () => {
    await withEngine(
      BY_OUTPUT.runbook(),
      Effect.gen(function* () {
        const rb = yield* ready
        const settings = yield* SettingsStore
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect((yield* rb.nextFiles)?._tag).toBe("Rendering")
        yield* settings.change({ instructionMode: true })
        yield* settle
        expect(yield* rb.nextFiles).toBeUndefined()
      }),
    )
  })
})

describe("a preview that reads more than the value that renders", () => {
  const peekOf = (text: string) => `<Peek id="gen" text="${text}" />`
  const shown = (rb: Effect.Success<ReturnType<typeof opened>>) =>
    Effect.map(rb.shown("gen"), (at) => at?.viewData)

  it("isn't read with a blank when the output it reads last is there", async () => {
    await withEngine(
      page(source(), peekOf("{{ .outputs.src.Label }} {{ .outputs.src.Other }}")),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* eventually(shown(rb), (view) => view?._tag === "Read")
        previewed.length = 0
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect(previewed).toEqual([])
        yield* open
        yield* settle
        expect(valuesAt(previewed, "src.Label")).toEqual(["API"])
      }),
    )
  })

  it("says which block it waits for, and is Reading once that block is done", async () => {
    await withEngine(
      page(source(), '<Emit id="up" />', peekOf("{{ .outputs.src.Label }} {{ .outputs.up.v }}")),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect(yield* shown(rb)).toEqual({
          _tag: "Waiting",
          by: [{ _tag: "WaitingFor", block: blockId("up"), capability: "run" }],
        })
        yield* rb.run("up")
        yield* rb.ended("up")
        yield* settle
        expect(yield* shown(rb)).toEqual({ _tag: "Reading" })
      }),
    )
  })

  it("isn't read again when the value comes back to what it was read with", async () => {
    await withEngine(
      page(source(), peekOf("{{ .outputs.src.Label }}")),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        yield* eventually(shown(rb), (view) => view?._tag === "Read")
        previewed.length = 0
        yield* shut
        yield* rb.set("src", { Name: "Web" })
        yield* open
        yield* settle
        expect([previewed, (yield* shown(rb))?._tag]).toEqual([[], "Read"])
      }),
    )
  })
})

describe("a field shown by a field that renders, while it renders", () => {
  it("isn't in its form until that is decided", async () => {
    await withEngine(
      yaml('<Form id="src">', "</Form>", [
        ...nameAndLabel(false),
        ...field("Extra", ["  default: dflt", "  showWhen: { Label: [API] }"]),
      ]),
      Effect.gen(function* () {
        const rb = yield* opened()
        const names = Effect.map(rb.block("src"), (view) =>
          asForm(view).fields?.map(({ name }) => name),
        )
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect(yield* names).toEqual(["Name", "Label"])
        yield* open
        yield* settle
        expect(yield* names).toEqual(["Name", "Label", "Extra"])
      }),
    )
  })
})

describe("what a page shows of an output that renders again", () => {
  for (const [name, text, there] of [
    ["the output", "{{ .outputs.src.Label }}", "WEB"],
    ["a condition on it", "{{ if .outputs.src.Label }}yes{{ else }}no{{ end }}", "yes"],
  ] as const)
    it(`is what it showed before there was one: ${name}`, async () => {
      await withEngine(
        page(
          source(),
          `<Scripted id="gen" command="echo" title="${text}" env={{ LABEL: "${text}" }} />`,
        ),
        Effect.gen(function* () {
          const rb = yield* opened()
          const now = Effect.map(rb.shown("gen"), (at) => ({
            props: at?.props,
            env: at?.nextRun?.env,
          }))
          const before = yield* now
          yield* rb.run("src")
          yield* settle
          expect((yield* now).props).toMatchObject({ title: there })
          yield* shut
          yield* rb.set("src", { Name: "api" })
          expect(yield* now).toEqual(before)
        }),
      )
    })
})

describe("an output read more than once in one step", () => {
  it("is the same at each read, while it renders and in what is run", async () => {
    await withEngine(
      page(
        source(),
        '<Scripted id="gen" command="echo" env={{ A: "{{ .outputs.src.Label }}", B: "{{ .outputs.src.Label }}" }} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        const env = Effect.map(rb.shown("gen"), (at) => at?.nextRun?.env)
        const both = (state: object) => [
          { name: "A", parts: [{ state }] },
          { name: "B", parts: [{ state }] },
        ]
        yield* shut
        yield* rb.set("src", { Name: "api" })
        expect(yield* env).toMatchObject(both({ _tag: "Waiting" }))
        yield* open
        yield* settle
        expect(yield* env).toMatchObject(both({ _tag: "Shown", value: "API" }))
        expect((yield* rb.run())._tag).toBe("Started")
        yield* rb.ended()
        expect([valuesAt(ran, "env.A"), valuesAt(ran, "env.B")]).toEqual([["API"], ["API"]])
      }),
    )
  })
})

describe("a step where a form reads a form further down the page", () => {
  const read = (id: string, key = "Name") => `{{ .outputs.${id}.${key} }}`
  const form = (id: string, ...fields: ReadonlyArray<ReadonlyArray<string>>) =>
    yaml(`<Form id="${id}">`, "</Form>", fields.flat())
  const text = (name: string, byDefault: string, required = false) =>
    field(name, [
      ...(required ? ["  required: true"] : []),
      `  default: ${JSON.stringify(byDefault)}`,
    ])
  const echoes = (id: string) => `<Scripted id="gen" command="echo" env={{ A: "${read(id)}" }} />`
  const Y_READS_Z = [
    form("y", text("Name", "111"), text("Req", read("z", "Req"), true)),
    form("z", text("Req", "r", true)),
  ] as const

  const cloud = (): ScriptedProvider => {
    let account = ""
    const identity = () => ({
      principal: "me",
      kind: "user" as const,
      method: "sso",
      targets: { account: { id: account, name: account } },
    })
    return {
      info: {
        methods: [{ name: "sso", label: "SSO", fields: [] }],
        levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
        sources: [],
        requirements: [],
        names: ["account"],
      },
      detect: (_sources, constraints) =>
        Effect.sync(() => {
          account = constraints.pins["account"] ?? ""
          return Option.some({ identity: identity(), source: "env" })
        }),
      select: () => Effect.sync(identity),
      env: Effect.sync(() => ({
        values: [
          {
            name: "account",
            value: Redacted.make(account),
            sensitive: false,
            to: ["output" as const],
            file: false,
          },
        ],
        expiresAt: Option.none(),
      })),
      signOut: Effect.void,
    }
  }
  const calls: ProviderCall[] = []
  const signIns = { providers: { cloud }, calls }

  const stepOf = <E, R, A, F, S>(
    events: Effect.Effect<ReadonlyArray<EngineEvent>, E, R>,
    step: Effect.Effect<A, F, S>,
  ) =>
    Effect.gen(function* () {
      const before = (yield* events).length
      yield* step
      yield* settle
      return (yield* events).slice(before)
    })

  it("shows each value at once, so the first press runs with what is shown", async () => {
    await withEngine(
      page(echoes("src"), form("src", text("Name", read("y"))), ...Y_READS_Z),
      Effect.gen(function* () {
        const rb = yield* opened(["z", "y", "src"])
        const shown = Effect.gen(function* () {
          const outputs = yield* rb.engine.getOutputs({ session: rb.session })
          return [outputs["src"]?.["Name"], (yield* rb.shown("gen"))?.nextRun?.env]
        })
        const api = [
          { _tag: "Shown", value: "111" },
          [{ name: "A", parts: [{ state: { _tag: "Shown", value: "111" } }] }],
        ]
        expect(yield* shown).toMatchObject(api)
        yield* rb.set("z", { Req: "" })
        expect(yield* shown).toMatchObject(api)
        expect((yield* rb.run())._tag).toBe("Started")
        yield* rb.ended()
        expect(valuesAt(ran, "env.A")).toEqual(["111"])
      }),
    )
  })

  it("settles a chain of forms in one step, with a value blanked and with it given", async () => {
    const ids = Array.from({ length: 6 }, (_, n) => `f${n}`)
    await withEngine(
      page(
        ...ids.map((id, n) => form(id, text("Name", read(n === 5 ? "y" : `f${n + 1}`)))),
        ...Y_READS_Z,
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["z", "y", ...[...ids].reverse()])
        const names = Effect.map(rb.engine.getOutputs({ session: rb.session }), (outputs) =>
          ids.map((id) => outputs[id]?.["Name"]),
        )
        for (const Req of ["", "s"]) {
          yield* rb.engine.setValues({ ...rb.target("z"), values: { Req } })
          expect(yield* names).toEqual(ids.map(() => ({ _tag: "Shown", value: "111" })))
          expect(
            yield* stepOf(rb.events, rb.engine.markDone({ ...rb.target("f0"), done: false })),
          ).toEqual([])
        }
      }),
    )
  })

  it("ends each step, the same way, of forms that a person made read each other round", async () => {
    const ids = ["a", "b", "c"]
    await withEngine(
      page(...ids.map((id) => form(id, text("Req", "r", true), text("X", "")))),
      Effect.gen(function* () {
        const rb = yield* opened(ids)
        const views = Effect.forEach(ids, (id) =>
          Effect.map(rb.block(id), (view) => [asForm(view).status, asForm(view).outputs]),
        )
        const steps = [
          ["a", { Req: read("b", "X") }],
          ["b", { Req: read("c", "X") }],
          ["c", { Req: read("a", "X") }],
          ["c", { X: "x" }],
        ] as const
        for (const [id, values] of steps) {
          yield* rb.engine.setValues({ ...rb.target(id), values })
          const ended = yield* views
          yield* rb.engine.markDone({ ...rb.target("a"), done: false })
          expect(yield* views).toEqual(ended)
        }
      }),
    )
  })

  it("doesn't start a sign-in over when what it reads ends the step as it was", async () => {
    const [y, z] = Y_READS_Z
    await withEngine(
      page(y, `<CloudLogin id="s" account="${read("y")}" />`, z),
      Effect.gen(function* () {
        const rb = yield* opened(["z", "y"])
        yield* rb.engine.actOnCredential({ ...rb.target("s"), action: { _tag: "Confirm" } })
        yield* settle
        const before = calls.length
        const logged = yield* stepOf(rb.events, rb.set("z", { Req: "" }))
        expect(logged.map(({ _tag }) => _tag)).not.toContain("CredentialStartedOver")
        expect(calls.slice(before)).toEqual([])
      }),
      signIns,
    )
  })

  it("has the forms above a sign-in that starts over follow it in that step", async () => {
    await withEngine(
      page(
        form("g3", text("Name", read("g2"))),
        form("g2", text("Name", read("g1"))),
        form("g1", text("Name", read("s", "account"))),
        `<CloudLogin id="s" account="${read("y")}" />`,
        form("y", text("Name", "111")),
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["y"])
        yield* rb.engine.actOnCredential({ ...rb.target("s"), action: { _tag: "Confirm" } })
        yield* settle
        for (const id of ["g1", "g2", "g3"]) yield* rb.run(id)
        yield* rb.set("y", { Name: "222" })
        const logged = yield* stepOf(rb.events, rb.run("y"))
        const followed = logged.findIndex(
          (event) => event._tag === "OutputsPublished" && event.block === "g3",
        )
        const signInIdle = logged.findIndex(
          (event) => event._tag === "BlockStatusChanged" && event.block === "s",
        )
        expect(followed).toBeGreaterThan(-1)
        expect(followed).toBeLessThan(signInIdle)
      }),
      signIns,
    )
  })

  it("resolves an agent's request before the values that come back in that step", async () => {
    await withEngine(
      page(echoes("y"), ...Y_READS_Z),
      Effect.gen(function* () {
        const rb = yield* opened(["z", "y"])
        expect((yield* asAgent(rb.run("gen")))._tag).toBe("AwaitingApproval")
        const logged = yield* stepOf(rb.events, rb.set("z", { Req: "" }))
        const moves = logged.flatMap((event) =>
          event._tag === "ApprovalResolved"
            ? [event._tag]
            : event._tag === "OutputsPublished" || event._tag === "OutputsWithdrawn"
              ? [`${event._tag} ${event.block}`]
              : [],
        )
        expect(moves).toEqual([
          "OutputsWithdrawn y",
          "OutputsWithdrawn z",
          "ApprovalResolved",
          "OutputsPublished y",
        ])
      }),
      { settings: { agentAccess: true, confirmAgentRuns: true } },
    )
  })

  it("logs the status of a sign-in that a circle of forms leaves it in", async () => {
    await withEngine(
      page(
        form("p", text("Name", read("a", "X"))),
        form("a", text("Req", "r", true), text("X", "111"), text("P", "none")),
        `<CloudLogin id="s" account="${read("a", "X")}" />`,
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["a"])
        yield* rb.set("a", { Req: read("s", "account"), P: read("p") })
        yield* rb.set("a", { X: "222" })
        const logged = yield* stepOf(rb.events, rb.run("a"))
        expect(
          logged.flatMap((event) =>
            event._tag === "BlockStatusChanged" && event.block === "s" ? [event.status._tag] : [],
          ),
        ).toEqual(["Idle", "Running", "Done"])
      }),
      signIns,
    )
  })

  it("is blocked at once in a session opened again, as it was when the session closed", async () => {
    const ids = Array.from({ length: 8 }, (_, n) => `f${n}`)
    const links = ids.map((id, n) =>
      form(id, n === ids.length - 1 ? text("Name", "") : text("Name", read(`f${n + 1}`), true)),
    )
    await withEngine(
      page(echoes("f0"), ...links),
      Effect.gen(function* () {
        const rb = yield* opened(ids)
        const status = Effect.map(rb.block(), (view) => asTask(view).status)
        // A step that changes nothing: what the session closes with is settled.
        yield* rb.engine.markDone({ ...rb.target("gen"), done: false })
        const left = yield* status
        expect(left._tag).toBe("Blocked")
        yield* rb.engine.closeSession({ session: rb.session })
        yield* rb.engine.resumeSession({ session: rb.session })
        expect(yield* status).toEqual(left)
      }),
      { database: memorySessionDatabase() },
    )
  })
})

describe("a value a renewed sign-in renders again while a run that is checked reads a setting", () => {
  const RENEWS_AT = 60_000
  const WARNING = 5 * 60_000
  const RUNBOOK_TEXT = page(
    '<GitLogin id="git" form />',
    yaml('<Form id="src">', "</Form>", [
      ...field("Name", ['  default: "{{ .outputs.git.user }}"']),
      ...field("Label", [`  default: "${UPPER}"`]),
    ]),
    '<Waits id="gen" env={{ LABEL: "{{ .outputs.src.Label }}" }} />',
  )
  const account = { name: "one", expiresAt: 0 }
  const git = (): ScriptedProvider => ({
    info: {
      methods: [{ name: "token", label: "Token", fields: [] }],
      levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
      sources: [],
      requirements: [],
      names: ["GITHUB_TOKEN", "user"],
    },
    targets: () => Effect.succeed([{ id: "github.com", name: "GitHub" }]),
    signIn: () =>
      Stream.make({
        _tag: "SignedIn",
        identity: {
          principal: "me",
          kind: "user",
          method: "token",
          targets: { host: { id: "github.com", name: "GitHub" } },
        },
      }),
    env: Effect.sync(() => ({
      values: [
        {
          name: "user",
          value: Redacted.make(account.name),
          sensitive: false,
          to: ["output"],
          file: false,
        },
      ],
      expiresAt: Option.some(DateTime.makeUnsafe(account.expiresAt)),
    })),
  })

  /** Presses, holds one read of the settings that follows the question, and renews the sign-in. */
  const pressedThroughSettings = (before: number, approved: boolean) =>
    Effect.gen(function* () {
      account.name = "one"
      account.expiresAt = WARNING + RENEWS_AT
      const rb = yield* opened()
      yield* rb.engine.actOnCredential({
        ...rb.target("git"),
        action: { _tag: "SignIn", method: "token", fields: {}, targets: { host: "github.com" } },
      })
      yield* settle
      yield* rb.run("src")
      yield* asAgent(rb.engine.confirmValues(rb.target("src")))
      yield* settle
      const asked = approved ? yield* asAgent(rb.run()) : undefined
      if (approved && asked?._tag !== "AwaitingApproval")
        throw new Error(`Not asked: ${JSON.stringify(asked)}`)
      yield* TestClock.setTime(RENEWS_AT - 1_000)
      const met = yield* Deferred.make<void>()
      asking = 0
      question = met
      const pressed = yield* Effect.forkChild(
        asked?._tag === "AwaitingApproval"
          ? rb.engine.resolveApproval({
              session: rb.session,
              approval: asked.approval,
              approve: true,
            })
          : rb.run(),
      )
      yield* turns
      expect(asking).toBe(1)
      const gate = yield* Deferred.make<void>()
      settingsRead = { gate, before }
      yield* Deferred.succeed(met, undefined)
      yield* turns
      yield* shut
      account.name = "two"
      account.expiresAt = WARNING * 100
      yield* TestClock.adjust(1_000)
      yield* settle
      const label = asForm(yield* rb.block("src")).outputs?.["Label"]
      settingsRead = undefined
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(pressed)
      yield* settle
      expect(label).toBeUndefined()
      const failed = (yield* rb.events).filter(
        (event) => event._tag === "BlockStatusChanged" && event.status._tag === "Failed",
      )
      return { labels: valuesAt(ran, "env.LABEL"), failed }
    })

  for (const [who, approved] of [
    ["a person's run", false],
    ["an approved run", true],
  ] as const)
    it(`never starts without it: ${who}`, async () => {
      for (const before of [0, 1, 2, 3, 4, 5, 6, 7]) {
        const { labels, failed } = await withEngine(
          RUNBOOK_TEXT,
          pressedThroughSettings(before, approved),
          {
            settings: { agentAccess: true, confirmAgentRuns: true },
            providers: { git },
          },
        )
        expect({ blank: labels.filter((label) => label !== "ONE"), failed }).toEqual({
          blank: [],
          failed: [],
        })
      }
    })
})

describe("a field a task takes from the form it reads", () => {
  it("shows the options its own field lists", async () => {
    const env = ["- name: Env", "  type: enum", "  options: { _tag: Listed, values: [dev, prod] }"]
    await withEngine(
      page(
        yaml('<Form id="src">', "</Form>", [...env, "  default: prod"]),
        yaml('<Inherits id="gen" inputsId={["src"]}>', "</Inherits>", [...env, "  default: dev"]),
      ),
      Effect.gen(function* () {
        const rb = yield* opened(["src"])
        const found = asTask(yield* rb.block()).fields?.find(({ name }) => name === "Env")
        expect(found).toMatchObject({ type: "enum", value: shownText("prod") })
        expect(found?.type === "enum" ? found.options?.length : found).toBe(2)
      }),
    )
  })
})

describe("an accept whose value renders while it checks its question", () => {
  it("is refused naming the field", async () => {
    await withEngine(
      page(
        '<GitLogin id="git" form />',
        yaml('<Form id="src">', "</Form>", [
          ...field("Name", ['  default: "{{ .outputs.git.user }}"']),
          ...field("Label", [`  default: "${UPPER}"`]),
          ...field("Other", ["  default: o"]),
        ]),
        '<Waits id="gen" env={{ LABEL: "{{ .outputs.src.Label }}{{ .outputs.src.Other }}" }} />',
      ),
      Effect.gen(function* () {
        const rb = yield* signedIn
        yield* rb.run()
        yield* rb.ended()
        yield* rb.set("src", { Other: "p" })
        yield* eventually(rb.nextFiles, (state) => state?._tag === "Rendered")
        const next = yield* rb.engine.getNextFiles(rb.target("gen"))
        const asked = yield* Deferred.make<void>()
        question = asked
        // Near the renewal, so the question isn't given up on before it.
        yield* TestClock.setTime(SIGN_IN_RENEWS_AT - 1_000)
        const accepting = yield* Effect.forkChild(
          rb.engine.runBlock({ ...rb.target("gen"), nextFilesVersion: next.version }),
        )
        yield* settle
        expect([asking, accepting.pollUnsafe()]).toEqual([2, undefined])
        yield* renews
        yield* Deferred.succeed(asked, undefined)
        expect(yield* Fiber.join(accepting)).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [empty("src", "Label")] },
        })
      }),
      { providers: { git: renewingGit } },
    )
  })
})
