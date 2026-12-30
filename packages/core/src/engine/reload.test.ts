import { describe, expect, it } from "bun:test"
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect"
import {
  BlockId,
  defineCredential,
  defineForm,
  defineTask,
  RunbookPath,
  type TaskError,
  type TaskEvent,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { templateText } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import {
  type CredentialEnv,
  CredentialProviders,
  type Identity,
  type ProviderConfig,
  type ProviderInfo,
} from "../credential/provider.ts"
import type { ConfigError } from "../document/configError.ts"
import type { ContentHash } from "../document/contentHash.ts"
import { MAX_LIST_ITEMS } from "../document/markdownWork.ts"
import { writeRendered } from "../domain/files/writeRendered.ts"
import { FileSystem } from "../services/FileSystem.ts"
import {
  blockOfStateDir,
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { eventually } from "../test-utils/eventually.ts"
import { settle } from "../test-utils/settle.ts"
import { runOnQuickClock } from "../test-utils/quickClock.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { SettingsStore } from "./settings.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { toyFormSpec, TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask, statusOf } from "../test-utils/views.ts"
import { Engine, type LiveEnvironment, RunbookReloads } from "./engine.ts"
import { type ReloadBy, type ReloadFilesFrom, SessionWork } from "./session.ts"
import {
  type BlockView,
  Caller,
  type EventEnvelope,
  LIMITS,
  type SessionView,
  type SettingsChange,
  UnknownApproval,
  type ViewDataView,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const SLOW_RUNBOOK = "/rb/slow.mdx"
const blockId = Schema.decodeSync(BlockId)
const toPath = Schema.decodeSync(RunbookPath)

type Script = (input: TaskInput) => Stream.Stream<TaskEvent<string>, TaskError>

const says =
  (line: string, value: string): Script =>
  () =>
    Stream.make({ _tag: "Log", stream: "stdout", line }, { _tag: "Output", key: "out", value })

interface Gate {
  readonly taken: Deferred.Deferred<void>
  readonly open: Deferred.Deferred<void>
}
const makeGate = (): Gate => ({ taken: Deferred.makeUnsafe(), open: Deferred.makeUnsafe() })
const gated =
  (gate: Gate): Script =>
  () =>
    Stream.fromEffectDrain(
      Effect.andThen(Deferred.succeed(gate.taken, undefined), Deferred.await(gate.open)),
    )

const renderedAt: number[] = []

const registryWith = (scripts: Readonly<Record<string, Script>>) => ({
  ...TOY_REGISTRY,
  FileForm: defineForm({
    name: "FileForm",
    since: "0.1.0",
    class: "form",
    props: Schema.Struct({ path: RunbookPath }),
    children: { kind: "none" },
    references: {},
    runbookFiles: (p) => [p.path],
    outputs: () => ({}),
    fields: () => Effect.succeed(toyFormSpec([{ name: "region", type: "string" }])),
  }),
  Run: defineTask({
    ...TOY_REGISTRY.Run,
    run: (p, input) => scripts[p.command ?? ""]?.(input) ?? Stream.empty,
  }),
  ListLogin: defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "ListLogin",
    reach: {
      prop: "note",
      level: "account",
      noun: { one: "account", many: "accounts" },
      env: "ACCOUNT_",
      roles: () => [{ role: "dev" }, { role: "prod" }],
    },
  }),
  Show: defineTask({
    ...TOY_REGISTRY.Run,
    name: "Show",
    run: () => Stream.empty,
    instruction: (_p, reads) => [
      {
        kind: "text",
        markdown: Array.from(
          reads.values,
          ([name, value]) => `${name}=${templateText(Redacted.value(value))}`,
        ).join(" "),
      },
    ],
  }),
  Script: defineTask({
    name: "Script",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ path: RunbookPath }),
    children: { kind: "none" },
    references: {},
    runbookFiles: (p) => [p.path],
    scripts: { sources: (p) => [{ _tag: "File", path: p.path }], language: () => "bash" },
    effects: ["process"],
    outputs: () => ({}),
    run: () => Stream.empty,
    instruction: () => [],
  }),
  Copies: defineTask({
    name: "Copies",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({
      command: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(RunbookPath),
    }),
    children: { kind: "none" },
    references: {},
    runbookFiles: (p) => (p.path === undefined ? [] : [p.path]),
    scripts: {
      sources: (p) =>
        p.path === undefined
          ? [{ _tag: "Prop", prop: "command" }]
          : [{ _tag: "File", path: p.path }],
      language: () => "bash",
    },
    effects: ["process"],
    outputs: () => ({ out: { sensitive: false } }),
    run: (_p, input) =>
      Stream.make({
        _tag: "Output",
        key: "out",
        value: Option.match(input.runbookFolder?.files ?? Option.none(), {
          onNone: () => "(no copy)",
          onSome: (files) => {
            const lib = files.get("lib.sh")
            return lib === undefined ? "(no lib.sh)" : new TextDecoder().decode(lib.bytes)
          },
        }),
      }),
    instruction: () => [],
  }),
  Announces: defineTask({
    name: "Announces",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ title: Schema.String, done: Schema.String }),
    children: { kind: "none" },
    references: {},
    effects: [],
    outputs: () => ({}),
    run: () => Stream.empty,
    instruction: () => [],
    messages: { success: "done" },
  }),
  Written: defineTask({
    name: "Written",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["files"],
    outputs: () => ({}),
    paths: () => ({ output: { root: "generated" as const, path: "." } }),
    renderOutput: (_p, _reads, into) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem
        renderedAt.push(yield* Clock.currentTimeMillis)
        yield* Effect.orDie(fs.writeFile(`${into}/out.txt`, "rendered\n"))
      }),
    run: (_p, input) =>
      input.rendered === undefined
        ? Stream.die("A Written's run is given its render.")
        : writeRendered(input.rendered, input.paths.output, {
            root: "generated",
            noun: "file",
            renderer: "Written",
            shown: (at) => at,
          }),
    instruction: () => [],
  }),
})

const CLOUD_INFO: ProviderInfo = {
  methods: [],
  levels: [],
  sources: [],
  requirements: [],
  names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "token"],
}
const WHO: Identity = {
  principal: "arn:cloud::111:role/Admin",
  kind: "role",
  method: "sso",
  targets: { account: { id: "111", name: "acct-111" } },
}
const cloudEnv = (token: string): CredentialEnv => ({
  values: [
    { name: "CLOUD_TOKEN", value: Redacted.make(token), sensitive: true, to: ["env"], file: false },
    { name: "account", value: Redacted.make("111"), sensitive: false, to: ["output"], file: false },
  ],
  expiresAt: Option.none(),
})
const finds = (_config: ProviderConfig): ScriptedProvider => ({
  info: CLOUD_INFO,
  detect: () => Effect.succeed(Option.some({ identity: WHO, source: "env" })),
  env: Effect.succeed(cloudEnv("tok-SECRET")),
})

interface Providers {
  readonly calls: ProviderCall[]
  readonly opens: string[]
  readonly layer: Layer.Layer<CredentialProviders>
}
const providersOf = (
  scripts: Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>,
): Providers => {
  const calls: ProviderCall[] = []
  const opens: string[] = []
  const layer = Layer.effect(
    CredentialProviders,
    Effect.gen(function* () {
      const inner = yield* CredentialProviders
      return {
        open: (name: string, config: ProviderConfig) =>
          Effect.tap(inner.open(name, config), () => {
            const block = blockOfStateDir(config.stateDir)
            opens.push(`open ${block}`)
            return Effect.addFinalizer(() => Effect.sync(() => opens.push(`close ${block}`)))
          }),
      }
    }),
  ).pipe(Layer.provide(testCredentialProviders(scripts, calls)))
  return { calls, opens, layer }
}

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem | SettingsStore>,
  {
    scripts = {},
    providers = providersOf({}),
    database = memorySessionDatabase(),
    files = {},
    settings = {},
    boilerplate = {},
    processEnvironment = {},
    liveEnvironment,
    links = {},
  }: {
    readonly links?: Readonly<Record<string, string>>
    readonly processEnvironment?: Readonly<Record<string, string>>
    readonly liveEnvironment?: LiveEnvironment
    readonly scripts?: Readonly<Record<string, Script>>
    readonly providers?: Providers
    readonly database?: MemorySessionDatabase
    readonly files?: Readonly<Record<string, string>>
    readonly settings?: SettingsChange
    readonly boilerplate?: Parameters<typeof makeTestBoilerplate>[0]
  } = {},
): Promise<A> =>
  runOnQuickClock(
    // The engine's watchers read the settings once as they start: here, before a session is open.
    Effect.andThen(Effect.yieldNow, program).pipe(
      Effect.provide(
        Engine.layer({
          registry: registryWith(scripts),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment,
          ...(liveEnvironment === undefined ? {} : { liveEnvironment }),
        }),
      ),
      Effect.provide(providers.layer),
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate(boilerplate)),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook, ...files }, ["/rb"], links)),
      ),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const files = yield* FileSystem
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session } = result.session
  const target = (block: string) => ({ session, block: blockId(block) })
  return {
    view: result.session,
    trust: Effect.flatMap(engine.getSession({ session }), (view) =>
      engine.trustSession({ session, hash: view.trust.hash }),
    ),
    trustFor: (hash: SessionView["trust"]["hash"]) => engine.trustSession({ session, hash }),
    run: (block: string) =>
      Effect.andThen(
        engine.runBlock(target(block)),
        engine.waitForBlock({ ...target(block), timeoutMillis: 5000 }),
      ),
    start: (block: string) => engine.runBlock(target(block)),
    cancel: (block: string) => engine.cancelBlock(target(block)),
    reset: (block: string) => engine.resetBlock(target(block)),
    wait: (block: string) => engine.waitForBlock({ ...target(block), timeoutMillis: 5000 }),
    block: (block: string) => engine.getBlock(target(block)),
    status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
    task: (block: string) => Effect.map(engine.getBlock(target(block)), asTask),
    form: (block: string) => Effect.map(engine.getBlock(target(block)), asForm),
    set: (block: string, values: Readonly<Record<string, string>>) =>
      engine.setValues({ ...target(block), values }),
    enter: (block: string, from: string, key: string, value: string) =>
      engine.enterOutputs({ ...target(block), outputs: [{ block: blockId(from), key, value }] }),
    session: engine.getSession({ session }),
    document: engine.getDocument({ session }),
    write: (file: string, text: string) => files.writeFile(file, text),
    save: (text: string) =>
      Effect.andThen(
        files.writeFile(RUNBOOK, text),
        Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read", "watcher")),
      ),
    saveHeld: (text: string) =>
      Effect.andThen(
        files.writeFile(RUNBOOK, text),
        Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "held", "watcher")),
      ),
    reload: Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read", "watcher")),
    remove: (file: string) => files.rm(file),
    next: (tag: EventEnvelope["event"]["_tag"], sequence: number | undefined) =>
      Effect.map(
        Stream.runHead(
          Stream.filter(
            engine.events({ session, ...(sequence === undefined ? {} : { after: sequence }) }),
            (envelope) => envelope.event._tag === tag,
          ),
        ),
        Option.getOrThrow,
      ),
    seen: (...paths: ReadonlyArray<string>) =>
      Effect.flatMap(RunbookReloads, (reloads) =>
        reloads.filesChanged(
          session,
          paths.map((path) => toPath(path)),
        ),
      ),
    reloadFiles: (block: string, hash: ContentHash) =>
      engine.reloadFiles({ ...target(block), hash }),
    record: Effect.forkChild(Stream.runCollect(engine.events({ session }))),
    close: engine.closeSession({ session }),
  }
})

const after = (events: ReadonlyArray<EventEnvelope>, sequence: number | undefined) =>
  events
    .filter((envelope) => envelope.sequence > (sequence ?? -1))
    .map(({ event }) => ("block" in event ? `${event._tag} ${event.block}` : event._tag))

const formOf = (id: string, fields: ReadonlyArray<string>) =>
  [
    `<Form id="${id}">`,
    "```yaml",
    ...fields.flatMap((name) => [`- name: ${name}`, "  type: string"]),
    "```",
    "</Form>",
  ].join("\n")

const runbookOf = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

const hi = (value: string) => ({
  type: "root",
  children: [{ type: "paragraph", children: [{ type: "text", value }] }],
})

const BEFORE = runbookOf(
  formOf("form", ["region", "size"]),
  '<Run id="kept" command="kept" outputs={["out"]} />',
  '<Run id="changed" command="changed" outputs={["out"]} />',
  '<Run id="removed" command="removed" outputs={["out"]} />',
  '<Run id="dependent" command="dependent" dependsOn="changed" />',
)

const AFTER = runbookOf(
  '<Run id="added" command="kept" outputs={["out"]} />',
  formOf("form", ["region", "zone"]),
  '<Run id="kept" command="kept" outputs={["out"]} />',
  '<Run id="changed" command="changed" args={["--now"]} outputs={["out"]} />',
  '<Run id="dependent" command="dependent" dependsOn="changed" />',
)

const SCRIPTS = {
  kept: says("kept ran", "k"),
  changed: says("changed ran", "c"),
  removed: says("removed ran", "r"),
  dependent: says("dependent ran", "d"),
}

const DONE = { _tag: "Done", outcome: "success" } as const

const echoesRegion: Script = (input) =>
  Stream.make({
    _tag: "Output",
    key: "out",
    value: templateText(Redacted.value(input.values.get("region") ?? Redacted.make(""))),
  })

describe("a form's first Submit, across a reload", () => {
  it("stays with a form that is as it was, and goes with one that changed", () =>
    withEngine(
      runbookOf(
        formOf("form", ["region"]),
        '<Run id="read" command="echo" inputsId="form" outputs={["out"]} />',
        '<Run id="other" command="kept" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const readOut = Effect.map(
          Effect.andThen(rb.run("read"), rb.task("read")),
          (view) => view.outputs,
        )
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        yield* Effect.flatMap(Engine, (engine) =>
          engine.resetBlock({ session: rb.view.session, block: blockId("form") }),
        )

        yield* rb.save(
          runbookOf(
            formOf("form", ["region"]),
            '<Run id="read" command="echo" inputsId="form" outputs={["out"]} />',
            '<Run id="other" command="kept" args={["--now"]} />',
          ),
        )
        yield* rb.set("form", { region: "ap-south-1" })
        expect(yield* readOut).toEqual({ out: { _tag: "Shown", value: "ap-south-1" } })

        yield* rb.save(
          runbookOf(
            formOf("form", ["region", "zone"]).replace(
              "- name: region\n  type: string",
              "- name: region\n  type: string\n  default: eu-north-1",
            ),
            '<Run id="read" command="echo" inputsId="form" outputs={["out"]} />',
            '<Run id="other" command="kept" args={["--now"]} />',
          ),
        )
        expect((yield* rb.form("form")).fields?.[0]?.value).toEqual({
          _tag: "Shown",
          value: "ap-south-1",
        })
        const engine = yield* Engine
        expect(
          yield* engine.runBlock({ session: rb.view.session, block: blockId("read") }),
        ).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [{ _tag: "Unsubmitted", block: blockId("form") }] },
        })
      }),
      { scripts: { ...SCRIPTS, echo: echoesRegion } },
    ))
})

describe("a form's values, across a reload", () => {
  const withDefaults = (region: string, zone: string, ...more: ReadonlyArray<string>) =>
    [
      '<Form id="form">',
      "```yaml",
      "- name: region",
      "  type: string",
      `  default: ${region}`,
      "- name: zone",
      "  type: string",
      `  default: ${zone}`,
      ...more.flatMap((name) => [`- name: ${name}`, "  type: string"]),
      "```",
      "</Form>",
    ].join("\n")

  it("keeps each field's value when the form changes, a field nobody edited and its new default included", () =>
    withEngine(
      withDefaults("us-west-2", "z1"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.set("form", { zone: "mine" })
        yield* rb.save(withDefaults("us-east-1", "z2", "extra"))
        const values = Object.fromEntries(
          ((yield* rb.form("form")).fields ?? []).map((field) => [field.name, field.value]),
        )
        expect(values).toMatchObject({
          region: { _tag: "Shown", value: "us-west-2" },
          zone: { _tag: "Shown", value: "mine" },
        })
        expect(Object.keys(values)).toEqual(["region", "zone", "extra"])
      }),
    ))
})

describe("a credential block's read of a form's latest Submit, across a reload", () => {
  it("keeps it while the form is as it was, so an edit not submitted starts nothing over, and drops it once the form changed", () => {
    const providers = providersOf({ cloud: finds })
    const login =
      '<CloudLogin id="cloud" account="111" region="{{ .inputs.region }}" inputsId="form" />'
    const changed = formOf("form", ["region", "zone"]).replace(
      "- name: region\n  type: string",
      "- name: region\n  type: string\n  default: eu-north-1",
    )
    return withEngine(
      runbookOf(formOf("form", ["region"]), login, '<Run id="other" command="kept" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const signsIn = Effect.map(rb.block("cloud"), (view) =>
          asCredential(view).instruction?.map((step) =>
            step.kind === "text" ? step.markdown : step.kind,
          ),
        )
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        expect(statusOf((yield* rb.wait("cloud")).block)).toEqual(DONE)
        expect(yield* signsIn).toEqual(["Signs in to eu-west-1."])

        yield* rb.save(
          runbookOf(
            formOf("form", ["region"]),
            login,
            '<Run id="other" command="kept" args={["--now"]} />',
          ),
        )
        const opens = providers.opens.length
        yield* rb.set("form", { region: "ap-south-1" })
        expect(yield* rb.status("cloud")).toEqual(DONE)
        expect(yield* signsIn).toEqual(["Signs in to eu-west-1."])
        expect(providers.opens.slice(opens)).toEqual([])

        yield* rb.save(
          runbookOf(changed, login, '<Run id="other" command="kept" args={["--now"]} />'),
        )
        expect(yield* signsIn).toEqual(["Signs in to eu-north-1."])
      }),
      { providers, scripts: SCRIPTS },
    )
  })
})

describe("a credential block's read of a form in instruction mode", () => {
  it("is the form as typed, after a Submit too, as a task's read is; with the mode off, it is the Submit again, while a task reads the submitted form as typed", () => {
    const providers = providersOf({ cloud: finds })
    return withEngine(
      runbookOf(
        formOf("form", ["region"]),
        '<CloudLogin id="cloud" account="111" region="{{ .inputs.region }}" inputsId="form" />',
        '<Show id="show" command="none" inputsId="form" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        const settings = yield* SettingsStore
        yield* rb.trust
        const signsIn = Effect.map(rb.block("cloud"), (view) =>
          asCredential(view).instruction?.map((step) =>
            step.kind === "text" ? step.markdown : step.kind,
          ),
        )
        const shown = Effect.map(rb.block("show"), (view) => {
          const [part] = asTask(view).instruction ?? []
          return part?.kind === "text" ? part.markdown : undefined
        })
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        expect(statusOf((yield* rb.wait("cloud")).block)).toEqual(DONE)
        expect(yield* signsIn).toEqual(["Signs in to eu-west-1."])

        yield* settings.change({ instructionMode: true })
        yield* rb.set("form", { region: "ap-south-1" })
        yield* eventually(signsIn, (steps) => steps?.[0] === "Signs in to ap-south-1.")
        expect(yield* shown).toBe("region=ap-south-1")

        yield* settings.change({ instructionMode: false })
        yield* eventually(signsIn, (steps) => steps?.[0] === "Signs in to eu-west-1.")
        expect(yield* shown).toBe("region=ap-south-1")
      }),
      { providers, scripts: SCRIPTS },
    )
  })

  const staysSignedIn = (form: string, submits: boolean, signedAs: string) => {
    const providers = providersOf({ cloud: finds })
    return withEngine(
      runbookOf(
        form,
        '<CloudLogin id="cloud" account="111" region="{{ .inputs.region }}" inputsId="form" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        const settings = yield* SettingsStore
        yield* rb.trust
        const recording = yield* rb.record
        const signsIn = Effect.map(rb.block("cloud"), (view) =>
          asCredential(view).instruction?.map((step) =>
            step.kind === "text" ? step.markdown : step.kind,
          ),
        )
        if (submits) {
          yield* rb.set("form", { region: signedAs })
          yield* rb.run("form")
        }
        expect(statusOf((yield* rb.wait("cloud")).block)).toEqual(DONE)
        expect(yield* signsIn).toEqual([`Signs in to ${signedAs}.`])
        expect(providers.opens).toEqual(["open cloud"])

        yield* settings.change({ instructionMode: true })
        yield* rb.set("form", { region: "ap-south-1" })
        yield* eventually(signsIn, (steps) => steps?.[0] === "Signs in to ap-south-1.")
        yield* settle
        expect(yield* rb.status("cloud")).toEqual(DONE)
        expect(providers.opens).toEqual(["open cloud"])

        yield* settings.change({ instructionMode: false })
        yield* eventually(signsIn, (steps) => steps?.[0] === `Signs in to ${signedAs}.`)
        yield* settle
        expect(yield* rb.status("cloud")).toEqual(DONE)
        expect(providers.opens).toEqual(["open cloud"])

        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(events.filter(({ event }) => event._tag === "CredentialStartedOver")).toEqual([])
      }),
      { providers, scripts: SCRIPTS },
    )
  }

  it("keeps a block signed in from a submitted form signed in, its provider open, while a value is typed in the mode and once it turns off", () =>
    staysSignedIn(formOf("form", ["region"]), true, "eu-west-1"))

  it("keeps a block signed in from a form never submitted, at its default, signed in, its provider open, while a value is typed in the mode and once it turns off", () =>
    staysSignedIn(
      formOf("form", ["region"]).replace(
        "- name: region\n  type: string",
        "- name: region\n  type: string\n  default: eu-north-1",
      ),
      false,
      "eu-north-1",
    ))
})

describe("reloading a runbook with two blocks of one id", () => {
  it("keeps the first, whose id it is, when it is as it was", () =>
    withEngine(
      runbookOf(
        formOf("form", ["region"]),
        formOf("form", ["zone"]),
        '<Run id="other" command="kept" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        const done: BlockStatus = { _tag: "Done", outcome: "success" }
        expect(yield* rb.status("form")).toEqual(done)
        yield* rb.save(
          runbookOf(
            formOf("form", ["region"]),
            formOf("form", ["zone"]),
            '<Run id="other" command="kept" args={["--now"]} />',
          ),
        )
        expect(yield* rb.status("form")).toEqual(done)
      }),
    ))
})

describe("a task's next files, across a reload", () => {
  const WRITTEN = runbookOf('<Written id="written" />')
  const kept = (session: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      return yield* Effect.orElseSucceed(
        fs.readdir(`/state/${session}/renders`),
        () => [] as string[],
      )
    })
  const rendered = (rb: Effect.Success<typeof opened>) =>
    Effect.gen(function* () {
      for (let tries = 0; tries < 2000; tries++) {
        const found = (yield* rb.session).shown.find((one) => one.nextFiles?._tag === "Rendered")
        if (found?.nextFiles?._tag === "Rendered") return found.nextFiles
        yield* Effect.sleep("5 millis")
      }
      return yield* Effect.die("The next files never rendered.")
    })

  it("closes the render a block keeps, so its folder is gone, and clears what it showed: the reloaded document renders again, on the clock the block's renders keep", () =>
    withEngine(
      WRITTEN,
      Effect.gen(function* () {
        const rb = yield* opened
        const fs = yield* FileSystem
        renderedAt.length = 0
        yield* rb.trust
        yield* rb.run("written")
        const before = yield* rendered(rb)
        const [folder] = yield* kept(rb.view.session)
        expect(folder).toBeDefined()
        expect(yield* fs.exists(`/state/${rb.view.session}/renders/${folder}/out.txt`)).toBe(true)
        expect(yield* rb.save(`${WRITTEN}\n\nA note.`)).toEqual({ _tag: "Reloaded" })
        expect(yield* fs.exists(`/state/${rb.view.session}/renders/${folder}`)).toBe(false)
        const shown = (yield* rb.session).shown.find((one) => one.nextFiles !== undefined)
        expect(
          shown?.nextFiles?._tag === "Rendering" ||
            (shown?.nextFiles?._tag === "Rendered" && shown.nextFiles.version !== before.version),
        ).toBe(true)
        const again = yield* rendered(rb)
        expect(again.version).not.toBe(before.version)
        const [run, first, second] = renderedAt
        expect(renderedAt).toHaveLength(3)
        expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(LIMITS.viewDataEveryMillis - 5)
        expect(run).toBeDefined()
      }),
    ))
})

describe("reloading a session's runbook", () => {
  it("withdraws what an agent asked to run, in a block it keeps too: the person was asked about another runbook", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        const engine = yield* Engine
        const recording = yield* rb.record
        yield* rb.trust
        const asked = yield* Effect.provideService(rb.start("kept"), Caller, { origin: "agent" })
        if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
        const { approval } = asked
        const changed = BEFORE.replace('command="changed"', 'command="changed" args={["--now"]}')
        expect(yield* rb.save(changed)).toEqual({ _tag: "Reloaded" })
        const kept = yield* rb.task("kept")
        expect([kept.status, kept.approval]).toEqual([{ _tag: "Idle" }, undefined])
        const resolved = engine.resolveApproval({
          session: rb.view.session,
          approval,
          approve: true,
        })
        expect(yield* Effect.flip(resolved)).toEqual(new UnknownApproval({ approval }))
        expect((yield* rb.task("kept")).log).toBeUndefined()
        yield* rb.close
        const events = yield* Fiber.join(recording)
        const tags = after(events, undefined)
        expect(tags.indexOf("ApprovalResolved")).toBeGreaterThan(tags.indexOf("DocumentChanged"))
        expect(
          events.flatMap(({ event }) => (event._tag === "ApprovalResolved" ? [event] : [])),
        ).toEqual([{ _tag: "ApprovalResolved", approval, approved: false }])
      }),
      { scripts: SCRIPTS, settings: { agentAccess: true } },
    ))

  it("withdraws what agents asked of the person in the order they asked it, not the order of the blocks", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.trust
        const approvalOf = (block: string) =>
          Effect.gen(function* () {
            const asked = yield* Effect.provideService(rb.start(block), Caller, { origin: "agent" })
            if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
            return asked.approval
          })
        const removed = yield* approvalOf("removed")
        const kept = yield* approvalOf("kept")
        expect(yield* rb.save(AFTER)).toEqual({ _tag: "Reloaded" })
        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(
          events.flatMap(({ event }) =>
            event._tag === "ApprovalResolved" ? [event.approval] : [],
          ),
        ).toEqual([removed, kept])
      }),
      { scripts: SCRIPTS, settings: { agentAccess: true } },
    ))

  it("logs a kept form's fields again only when they change, though they read another block", () => {
    const linked = [
      '<Form id="linked">',
      "```yaml",
      "- name: region",
      "  type: string",
      '  default: "{{ .outputs.source.out }}"',
      "```",
      "</Form>",
    ].join("\n")
    const source = (command: string) => `<Run id="source" command="${command}" outputs={["out"]} />`
    return withEngine(
      runbookOf(source("kept"), linked, '<Run id="other" command="kept" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.trust
        const { sequence } = yield* rb.session
        const changed = runbookOf(source("kept"), linked, '<Run id="other" command="changed" />')
        expect(yield* rb.save(changed)).toEqual({ _tag: "Reloaded" })
        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(after(events, sequence).filter((tag) => tag.startsWith("FieldsChanged"))).toEqual([])
      }),
      { scripts: SCRIPTS },
    )
  })

  it("keeps each block that is as it was, starts over each that changed, drops each that went, and adds each new one", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1", size: "xl" })
        yield* rb.run("form")
        for (const block of ["kept", "changed", "removed", "dependent"]) yield* rb.run(block)
        const kept = yield* rb.block("kept")
        const { sequence } = yield* rb.session

        expect(yield* rb.save(AFTER)).toEqual({ _tag: "Reloaded" })

        const view = yield* rb.session
        const document = yield* rb.document
        expect(document.hash).not.toBe(rb.view.trust.hash)
        expect(view.trust).toEqual({ trusted: true, hash: document.hash })
        expect(view.blocks.map(({ block }) => String(block))).toEqual([
          "added",
          "form",
          "kept",
          "changed",
          "dependent",
        ])
        expect(yield* rb.block("kept")).toEqual({ ...kept, sequence: expect.any(Number) })
        const changed = yield* rb.task("changed")
        expect([changed.status, changed.log, changed.outputs]).toEqual([
          { _tag: "Idle" },
          undefined,
          {},
        ])
        const dependent = yield* rb.task("dependent")
        expect([dependent.status, dependent.actions]).toEqual([DONE, ["reset"]])
        expect(yield* rb.status("added")).toEqual({ _tag: "Idle" })
        expect(yield* Effect.flip(rb.block("removed"))).toMatchObject({ _tag: "UnknownBlock" })
        const form = yield* rb.form("form")
        expect(form.status).toEqual({ _tag: "Idle" })
        expect(form.fields?.map(({ name, value }) => [name, value])).toEqual([
          ["region", { _tag: "Shown", value: "eu-west-1" }],
          ["zone", undefined],
        ])

        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(after(events, sequence)).toEqual([
          "OutputsWithdrawn changed",
          "OutputsWithdrawn removed",
          "DocumentChanged",
          "TrustChanged",
          "FieldsChanged form",
          "OutputsWithdrawn form",
          "BlockStatusChanged added",
          "BlockStatusChanged form",
          "BlockStatusChanged changed",
          "BlockActionsChanged dependent",
          "SessionClosed",
        ])
        const changes = events.flatMap(({ event }) =>
          event._tag === "DocumentChanged" || event._tag === "TrustChanged" ? [event] : [],
        )
        expect(changes.slice(-2)).toEqual([
          { _tag: "DocumentChanged", hash: document.hash },
          { _tag: "TrustChanged", trust: { trusted: true, hash: document.hash } },
        ])
        const sequences = events.map((envelope) => envelope.sequence)
        expect(sequences).toEqual(sequences.map((_, i) => i))
      }),
      { scripts: SCRIPTS },
    ))

  it("withdraws the outputs a cancelled rerun kept when a reload starts its block over, and keeps them with a block it keeps", () => {
    const runs = new Map<string, number>()
    const onceThenHangs =
      (name: string): Script =>
      (input) => {
        const run = (runs.get(name) ?? 0) + 1
        runs.set(name, run)
        return run === 1 ? says(`${name} ran`, name)(input) : Stream.never
      }
    return withEngine(
      runbookOf(
        '<Run id="kept" command="kept" outputs={["out"]} />',
        '<Run id="changed" command="changed" outputs={["out"]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.trust
        for (const block of ["kept", "changed"]) {
          yield* rb.run(block)
          yield* rb.start(block)
          yield* rb.cancel(block)
        }
        const { sequence } = yield* rb.session
        expect(
          yield* rb.save(
            runbookOf(
              '<Run id="kept" command="kept" outputs={["out"]} />',
              '<Run id="changed" command="changed" args={["--now"]} outputs={["out"]} />',
            ),
          ),
        ).toEqual({ _tag: "Reloaded" })
        const [kept, changed] = [yield* rb.task("kept"), yield* rb.task("changed")]
        expect([kept.status?._tag, kept.outputs]).toEqual([
          "Failed",
          { out: { _tag: "Shown", value: "kept" } },
        ])
        expect([changed.status, changed.outputs]).toEqual([{ _tag: "Idle" }, {}])
        yield* rb.close
        expect(after(yield* Fiber.join(recording), sequence).slice(0, 1)).toEqual([
          "OutputsWithdrawn changed",
        ])
      }),
      { scripts: { kept: onceThenHangs("kept"), changed: onceThenHangs("changed") } },
    )
  })

  it("says no block's actions changed when a reload only moves blocks, each to where one with other actions was", () =>
    withEngine(
      runbookOf(
        '<Run id="idle" command="kept" outputs={["out"]} />',
        '<Run id="ran" command="kept" outputs={["out"]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("ran")
        expect([(yield* rb.block("idle")).actions, (yield* rb.block("ran")).actions]).toEqual([
          ["run"],
          ["run", "reset"],
        ])
        const { sequence } = yield* rb.session
        expect(
          yield* rb.save(
            runbookOf(
              '<Run id="added" command="kept" outputs={["out"]} />',
              '<Run id="idle" command="kept" outputs={["out"]} />',
              '<Run id="ran" command="kept" outputs={["out"]} />',
            ),
          ),
        ).toEqual({ _tag: "Reloaded" })
        yield* rb.close
        expect(after(yield* Fiber.join(recording), sequence)).toEqual([
          "DocumentChanged",
          "TrustChanged",
          "BlockStatusChanged added",
          "SessionClosed",
        ])
      }),
      { scripts: SCRIPTS },
    ))

  it("starts a block over when a shared prop its run is given changes, and keeps it when only its title does", () =>
    withEngine(
      runbookOf(
        '<Run id="titled" command="kept" title="Deploy" outputs={["out"]} />',
        '<Run id="staged" command="kept" env={{ STAGE: "dev" }} outputs={["out"]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("titled")
        yield* rb.run("staged")
        const titled = yield* rb.block("titled")
        expect(
          yield* rb.save(
            runbookOf(
              '<Run id="titled" command="kept" title="Deploy the VPC" outputs={["out"]} />',
              '<Run id="staged" command="kept" env={{ STAGE: "prod" }} outputs={["out"]} />',
            ),
          ),
        ).toEqual({ _tag: "Reloaded" })
        expect(yield* rb.block("titled")).toEqual({
          ...titled,
          title: "Deploy the VPC",
          sequence: expect.any(Number),
        })
        expect(yield* rb.status("staged")).toEqual({ _tag: "Idle" })
      }),
      { scripts: SCRIPTS },
    ))

  it.each([
    ["added", "", "exclusive"],
    ["taken out", "exclusive", ""],
  ])("starts a block over when `exclusive` is %s", (_, before, now) =>
    withEngine(
      `<Run id="alone" command="kept" ${before} outputs={["out"]} />`,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("alone")
        expect(yield* rb.status("alone")).toEqual(DONE)
        expect(
          yield* rb.save(`<Run id="alone" command="kept" ${now} outputs={["out"]} />`),
        ).toEqual({ _tag: "Reloaded" })
        const { outputs, status } = yield* rb.task("alone")
        expect([status, outputs]).toEqual([{ _tag: "Idle" }, {}])
      }),
      { scripts: SCRIPTS },
    ),
  )

  it("shows a task's message as markdown with no other line that says so, and keeps its run when only that message and its own title change", () => {
    const announced = (title: string, done: string) =>
      runbookOf(
        formOf("config", ["name"]),
        `<Announces id="ship" title="${title}" done="${done} {{ .inputs.name }}" inputsId="config" />`,
      )
    return withEngine(
      announced("Ship", "**Shipped**"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("ship")
        expect(yield* rb.status("ship")).toEqual(DONE)
        expect((yield* rb.session).shown).toMatchObject([
          { index: 1, props: { done: "**Shipped** " }, markdown: { done: expect.anything() } },
        ])

        yield* rb.save(announced("Ship the VPC", "**Gone**"))

        expect(yield* rb.status("ship")).toEqual(DONE)
        expect((yield* rb.session).shown).toMatchObject([{ props: { done: "**Gone** " } }])
      }),
    )
  })

  it("starts a block over when the names it needs from a sign-in's list change", () => {
    const reaching = (config: ProviderConfig): ScriptedProvider => ({
      ...finds(config),
      info: {
        ...CLOUD_INFO,
        levels: [{ name: "account", label: "Account", chosen: "afterSignIn", reach: true }],
      },
      reach: (_level, ids) => Effect.succeed(ids.map((id) => ({ id, status: "reachable" }))),
    })
    const needing = (name: string) =>
      runbookOf(
        '<ListLogin id="cloud" account="111" />',
        `<Run id="step" command="kept" envFrom={[{ id: "cloud", note: ["${name}"] }]} outputs={["out"]} />`,
      )
    return withEngine(
      needing("dev"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.wait("cloud")
        yield* eventually(rb.status("step"), (status) => status?._tag === "Idle")
        yield* rb.run("step")
        expect(yield* rb.status("step")).toEqual(DONE)
        expect(yield* rb.save(needing("prod"))).toEqual({ _tag: "Reloaded" })
        expect(yield* rb.status("step")).toEqual({ _tag: "Idle" })
      }),
      { providers: providersOf({ cloud: reaching }), scripts: SCRIPTS },
    )
  })

  const withCosmetic = (text: (prop: string) => string, account = "111") =>
    runbookOf(
      `<Run id="ship" command="kept" doneMessage="${text("doneMessage")}" outputs={["out"]} />`,
      [
        `<Publisher id="pick" outputs={{ PATH: "path" }} label="${text("label")}">`,
        "```yaml",
        "- name: path",
        "  type: string",
        "```",
        "</Publisher>",
      ].join("\n"),
      `<CloudLogin id="cloud" account="${account}" title="${text("title")}" />`,
    )

  it("keeps a block whose own props changed only in those it declares cosmetic: a task's run, a form's Submit, a credential block's login", () => {
    const providers = providersOf({ cloud: finds })
    return withEngine(
      withCosmetic((prop) => `${prop} as written`),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("ship")
        yield* rb.set("pick", { path: "envs/dev" })
        yield* rb.run("pick")
        expect(statusOf((yield* rb.wait("cloud")).block)).toEqual(DONE)
        const [ship, pick, cloud] = [
          yield* rb.task("ship"),
          yield* rb.form("pick"),
          yield* rb.block("cloud"),
        ]
        const calls = providers.calls.length
        const opens = providers.opens.length

        expect(yield* rb.save(withCosmetic((prop) => `${prop} edited`))).toEqual({
          _tag: "Reloaded",
        })

        const kept = (view: BlockView) => {
          switch (view.class) {
            case "task":
              return [view.status, view.log, view.outputs, view.fields]
            case "form":
              return [view.status, view.outputs, view.fields]
            case "credential":
              return [view.status, view.outputs]
            case "display":
              throw new Error(`Expected ${view.block} to have a status, not to be a display block.`)
          }
        }
        expect(kept(yield* rb.block("ship"))).toEqual(kept(ship))
        expect(kept(yield* rb.block("pick"))).toEqual(kept(pick))
        expect(kept(yield* rb.block("cloud"))).toEqual(kept(cloud))
        expect(ship.status).toEqual(DONE)
        expect(pick.outputs).toEqual({ PATH: { _tag: "Shown", value: "envs/dev" } })
        expect(providers.calls.slice(calls)).toEqual([])
        expect(providers.opens.slice(opens)).toEqual([])
      }),
      { providers, scripts: SCRIPTS },
    )
  })

  it("starts a block over when a prop it does not declare cosmetic changes beside one it does: a pin carries no login over", () => {
    const providers = providersOf({ cloud: finds })
    return withEngine(
      withCosmetic((prop) => `${prop} as written`),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("ship")
        expect(statusOf((yield* rb.wait("cloud")).block)).toEqual(DONE)
        const opens = providers.opens.length

        yield* rb.save(
          withCosmetic((prop) => `${prop} edited`, "222").replace(
            'command="kept"',
            'command="changed"',
          ),
        )

        const ship = yield* rb.task("ship")
        expect([ship.status, ship.log, ship.outputs]).toEqual([{ _tag: "Idle" }, undefined, {}])
        yield* rb.wait("cloud")
        expect(providers.opens.slice(opens)).toEqual(["close cloud", "open cloud"])
      }),
      { providers, scripts: SCRIPTS },
    )
  })

  it("logs again what each block shows, at its new place, once the runbook changed", () =>
    withEngine(
      runbookOf(
        formOf("config", ["name"]),
        '<Note title="Hi {{ .inputs.name }}" inputsId="config" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        expect((yield* rb.session).shown).toEqual([
          { index: 1, title: "Hi ", props: { title: "Hi " }, markdown: { title: hi("Hi ") } },
        ])
        const { sequence } = yield* rb.session
        expect(
          yield* rb.save(
            runbookOf(
              formOf("config", ["name"]),
              '<Note title="First" />',
              '<Note title="Hi {{ .inputs.name }}!" inputsId="config" />',
            ),
          ),
        ).toEqual({ _tag: "Reloaded" })
        const shown = {
          index: 2,
          title: "Hi !",
          props: { title: "Hi !" },
          markdown: { title: hi("Hi !") },
        }
        expect((yield* rb.session).shown).toEqual([shown])
        yield* rb.close
        const events = (yield* Fiber.join(recording)).filter((e) => e.sequence > (sequence ?? -1))
        expect(
          events.flatMap(({ event }) => (event._tag === "ShownChanged" ? [event.shown] : [])),
        ).toEqual([shown])
      }),
    ))

  it("hides a block the changed runbook writes inside a condition that doesn't hold, and shows it once it no longer is", () =>
    withEngine(
      runbookOf(
        '<Run id="pick" command="one" outputs={["P"]} />',
        '<Run id="later" command="one" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        expect((yield* rb.session).shown).toEqual([])
        const wrapped = runbookOf(
          '<Run id="pick" command="one" outputs={["P"]} />',
          '<When of="pick" key="P" is={["a"]} whenUnknown="hide">',
          '<Run id="later" command="one" />',
          "</When>",
        )
        expect(yield* rb.save(wrapped)).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.session).shown).toEqual([
          { index: 1, hidden: true },
          { index: 2, hidden: true },
        ])
        expect(
          yield* rb.save(
            runbookOf(
              '<Run id="pick" command="one" outputs={["P"]} />',
              '<Run id="later" command="one" />',
            ),
          ),
        ).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.session).shown).toEqual([])
        yield* rb.close
      }),
    ))

  it("fills what a block shows from the forms it reads at their new places, once the runbook changed", () =>
    withEngine(
      runbookOf(
        formOf("config", ["name"]),
        '<Note title="Hi {{ .inputs.name }}" inputsId="config" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.set("config", { name: "Ada" })
        yield* rb.run("config")
        expect((yield* rb.session).shown).toEqual([
          {
            index: 1,
            title: "Hi Ada",
            props: { title: "Hi Ada" },
            markdown: { title: hi("Hi Ada") },
          },
        ])
        yield* rb.save(
          runbookOf(
            '<Note title="First" />',
            formOf("config", ["name"]),
            '<Note title="Hi {{ .inputs.name }}" inputsId="config" />',
          ),
        )
        expect((yield* rb.session).shown).toEqual([
          {
            index: 2,
            title: "Hi Ada",
            props: { title: "Hi Ada" },
            markdown: { title: hi("Hi Ada") },
          },
        ])
      }),
    ))

  it("keeps a trusted session trusted for the new hash, with the runner it had", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.save(AFTER)
        const ran = asTask((yield* rb.run("added")).block)
        expect(ran.status).toEqual(DONE)
        expect(ran.log?.lines.map(({ text }) => text)).toEqual(["kept ran"])
        yield* rb.save(AFTER.replace('id="added" command="kept"', 'id="added" command="changed"'))
        const again = asTask((yield* rb.run("added")).block)
        expect(again.log?.lines.map(({ text }) => text)).toEqual(["changed ran"])
      }),
      { scripts: SCRIPTS },
    ))

  it("keeps an untrusted session untrusted, to be trusted for the new hash only", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        expect(yield* rb.save(AFTER)).toEqual({ _tag: "Reloaded" })
        const { hash } = yield* rb.document
        expect((yield* rb.session).trust).toEqual({ trusted: false, hash })
        expect(yield* rb.status("added")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "Untrusted" }],
        })
        expect(yield* rb.trustFor(rb.view.trust.hash)).toEqual({
          _tag: "HashChanged",
          current: hash,
        })
        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(
          events.flatMap(({ event }) => (event._tag === "TrustChanged" ? [event] : [])),
        ).toEqual([{ _tag: "TrustChanged", trust: { trusted: false, hash } }])
      }),
    ))

  it.each([false, true])(
    "takes a form's values back from the views it passed them to when it withdraws trust, but for instruction mode (%p)",
    (instructionMode) => {
      const passing = [
        formOf("config", ["region"]),
        '<Ask question="Shared?" inputsId="config" shares />',
        '<Ask id="where" question="Zone?" answers={["zone"]} inputsId="config" shares />',
      ]
      const passedIn = ({ trust, shown }: SessionView) => ({
        trusted: trust.trusted,
        to: shown.flatMap(({ index, viewData }) =>
          viewData?._tag === "Read" ? [[index, viewData.data]] : [],
        ),
      })
      const values = { region: "eu-west-1" }
      return withEngine(
        runbookOf(...passing),
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          const reread = (text: string) =>
            Effect.andThen(
              rb.write(RUNBOOK, text),
              reloads.reload(rb.view.session, "read", "reread"),
            )
          const rb = yield* opened
          yield* rb.set("config", values)
          for (const [text, first] of [
            [runbookOf(...passing, "More text."), 1],
            [runbookOf('<Note title="Above" />', ...passing), 2],
          ] as const) {
            yield* rb.trust
            if (!instructionMode) yield* rb.run("config")
            const given = passedIn(yield* rb.session)
            expect(given.trusted).toBe(true)
            expect(given.to.map(([, data]) => data)).toEqual([values, values])
            expect(yield* reread(text)).toEqual({ _tag: "Reloaded" })
            expect(passedIn(yield* rb.session)).toEqual({
              trusted: false,
              to: instructionMode
                ? [
                    [first, values],
                    [first + 1, values],
                  ]
                : [],
            })
          }
        }),
        { settings: { instructionMode } },
      )
    },
  )

  it("holds a reload back while a block runs, naming it, and takes it once the run ends, without another save", () => {
    const gate = makeGate()
    return withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        const { sequence } = yield* rb.session
        expect(yield* rb.save(AFTER)).toEqual({ _tag: "Running", blocks: [blockId("kept")] })
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)
        expect((yield* rb.session).blocks.map(({ block }) => block)).not.toContain("added")
        const held = { _tag: "Running", blocks: [blockId("kept")] } as const
        expect((yield* rb.session).reloadHeld).toEqual(held)
        expect((yield* rb.next("ReloadHeldChanged", sequence)).event).toEqual({
          _tag: "ReloadHeldChanged",
          held,
        })
        yield* Deferred.succeed(gate.open, undefined)
        const taken = yield* rb.next("DocumentChanged", sequence)
        expect((yield* rb.session).reloadHeld).toBeUndefined()
        expect((yield* rb.session).blocks.map(({ block }) => block)).toContain(blockId("added"))
        expect((yield* rb.next("ReloadHeldChanged", taken.sequence)).event).toEqual({
          _tag: "ReloadHeldChanged",
        })
        expect(yield* rb.reload).toEqual({ _tag: "Unchanged" })
      }),
      { scripts: { ...SCRIPTS, kept: gated(gate) } },
    )
  })

  it("holds a person's View > Reload of a changed runbook while a block runs, keeping trust, then takes it and asks for trust again once the run ends, the form's typed values kept", () => {
    const gate = makeGate()
    return withEngine(
      BEFORE,
      Effect.gen(function* () {
        const files = yield* FileSystem
        const rb = yield* opened
        const session = rb.view.session
        const hash = rb.view.trust.hash
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        const { sequence } = yield* rb.session
        yield* files.writeFile(RUNBOOK, AFTER)
        expect(yield* (yield* RunbookReloads).reload(session, "read", "reread")).toEqual({
          _tag: "Running",
          blocks: [blockId("kept")],
        })
        expect((yield* rb.session).trust).toEqual({ trusted: true, hash })
        expect((yield* rb.session).reloadHeld).toEqual({
          _tag: "Running",
          blocks: [blockId("kept")],
        })
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.next("DocumentChanged", sequence)
        const taken = yield* rb.document
        expect(taken.hash).not.toEqual(hash)
        expect((yield* rb.session).trust).toEqual({ trusted: false, hash: taken.hash })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
        const region = ((yield* rb.form("form")).fields ?? []).find(
          (field) => field.name === "region",
        )
        expect(region?.value).toEqual({ _tag: "Shown", value: "eu-west-1" })
      }),
      { scripts: { ...SCRIPTS, kept: gated(gate) } },
    )
  })

  it("takes the newest save alone when it was read while the run that held back an older one still stops", () => {
    const run = makeGate()
    const stop = makeGate()
    const text = (last: string) => runbookOf('<Run id="kept" command="kept" />', last)
    const stopsSlowly: Script = () =>
      Stream.fromEffectDrain(
        Effect.andThen(Deferred.succeed(run.taken, undefined), Effect.never),
      ).pipe(
        Stream.ensuring(
          Effect.andThen(Deferred.succeed(stop.taken, undefined), Deferred.await(stop.open)),
        ),
      )
    return withEngine(
      text("First."),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(run.taken)
        yield* rb.save(text("Second."))
        const recording = yield* rb.record
        const { sequence } = yield* rb.session
        const cancelling = yield* Effect.forkChild(rb.cancel("kept"))
        yield* Deferred.await(stop.taken)
        const saving = yield* Effect.forkChild(rb.save(text("Third.")))
        yield* settle
        yield* Deferred.succeed(stop.open, undefined)
        yield* Fiber.join(cancelling)
        yield* Fiber.join(saving)
        yield* settle
        expect(JSON.stringify((yield* rb.document).tree)).toContain("Third.")
        yield* rb.close
        const taken = after(yield* Fiber.join(recording), sequence)
        expect(taken.filter((event) => event === "DocumentChanged")).toHaveLength(1)
      }),
      { scripts: { kept: stopsSlowly } },
    )
  })

  it("ends a wait for a block whose approval a reload withdrew, though the block put at its old place then runs", () => {
    const gate = makeGate()
    return withEngine(
      '<Run id="asked" command="kept" />',
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened
        yield* rb.trust
        const asked = yield* Effect.provideService(rb.start("asked"), Caller, { origin: "agent" })
        expect(asked._tag).toBe("AwaitingApproval")
        const waiting = yield* Effect.forkChild(
          engine.waitForBlock({
            session: rb.view.session,
            block: blockId("asked"),
            timeoutMillis: 1_000,
          }),
          { startImmediately: true },
        )
        const reloaded = yield* rb.save(
          runbookOf('<Run id="first" command="first" />', '<Run id="asked" command="kept" />'),
        )
        yield* rb.start("first")
        yield* Deferred.await(gate.taken)
        const waited = yield* Fiber.join(waiting)
        yield* Deferred.succeed(gate.open, undefined)
        expect(reloaded).toEqual({ _tag: "Reloaded" })
        expect(waited.timedOut).toBe(false)
        const waitedFor = asTask(waited.block)
        expect([waitedFor.status, waitedFor.approval]).toEqual([{ _tag: "Idle" }, undefined])
      }),
      { scripts: { ...SCRIPTS, first: gated(gate) }, settings: { agentAccess: true } },
    )
  })

  it("reads at its new place the view data of a block a reload moves before the read it asked for starts: that read is for its old place", () => {
    const gate = makeGate()
    const database = memorySessionDatabase()
    const saving = makeHold()
    const first = '<Run id="first" command="first" outputs={["out"]} />'
    const shows = [
      '<Snippet id="shows" file="out.txt">',
      "```",
      "{{ .outputs.first.out }}",
      "```",
      "</Snippet>",
    ].join("\n")
    return withEngine(
      runbookOf(first, shows),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("first")
        yield* Deferred.await(gate.taken)
        database.holding.set("putEvent", saving)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Deferred.await(saving.reached)
        expect((yield* rb.status("first"))._tag).toBe("Done")
        const reloading = yield* Effect.forkChild(
          rb.save(runbookOf('<Run id="new" command="none" />', first, shows)),
        )
        const viewData = Effect.map(
          rb.session,
          (view) => view.shown.find((shown) => shown.index === 2)?.viewData,
        )
        for (let tries = 0; (yield* viewData) === undefined; tries++) {
          if (tries === 2_000) return yield* Effect.die(new Error("The reload never came."))
          yield* Effect.sleep("1 millis")
        }
        yield* Deferred.succeed(saving.release, undefined)
        expect(yield* Fiber.join(reloading)).toEqual({ _tag: "Reloaded" })
        for (let tries = 0; (yield* viewData)?._tag !== "Read"; tries++) {
          if (tries === 2_000)
            return yield* Effect.die(new Error(`It shows ${JSON.stringify(yield* viewData)}.`))
          yield* Effect.sleep("1 millis")
        }
      }),
      {
        scripts: {
          ...SCRIPTS,
          first: (input) => Stream.concat(gated(gate)(input), says("ran", "v")(input)),
        },
        database,
      },
    )
  })

  it("reads nothing again for a block whose read ended that a reload puts where a read waits to start", () => {
    const gate = makeGate()
    const database = memorySessionDatabase()
    const saving = makeHold()
    const rendered: string[] = []
    const first = '<Run id="first" command="first" outputs={["out"]} />'
    const snippetOf = (id: string, text: string) =>
      [`<Snippet id="${id}" file="${id}.txt">`, "```", text, "```", "</Snippet>"].join("\n")
    const shows = snippetOf("shows", "{{ .outputs.first.out }}")
    const still = snippetOf("still", "still")
    return withEngine(
      runbookOf(first, shows, still),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const viewDataAt = (index: number) =>
          Effect.map(
            rb.session,
            (view) => view.shown.find((shown) => shown.index === index)?.viewData,
          )
        const fileOf = (got: ViewDataView | undefined): unknown =>
          got?._tag === "Read" &&
          typeof got.data === "object" &&
          got.data !== null &&
          "file" in got.data
            ? got.data["file"]
            : undefined
        yield* eventually(viewDataAt(2), (got) => got?._tag === "Read")
        yield* rb.start("first")
        yield* Deferred.await(gate.taken)
        database.holding.set("putEvent", saving)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Deferred.await(saving.reached)
        expect((yield* rb.status("first"))._tag).toBe("Done")
        const reloading = yield* Effect.forkChild(rb.save(runbookOf(first, still, shows)))
        yield* eventually(viewDataAt(1), (got) => fileOf(got) === "still.txt")
        yield* Deferred.succeed(saving.release, undefined)
        expect(yield* Fiber.join(reloading)).toEqual({ _tag: "Reloaded" })
        yield* eventually(viewDataAt(2), (got) => got?._tag === "Read")
        // Past the turn a read started at place 1 waits for.
        yield* Effect.sleep(2 * LIMITS.viewDataEveryMillis)
        expect([...rendered].sort()).toEqual(["still", "{{ .outputs.first.out }}"])
      }),
      {
        scripts: {
          ...SCRIPTS,
          first: (input) => Stream.concat(gated(gate)(input), says("ran", "v")(input)),
        },
        database,
        boilerplate: {
          renderPreview: (template) =>
            Effect.sync(() => {
              rendered.push(template)
              return { text: template, length: template.length }
            }),
        },
      },
    )
  })

  it("names the blocks still running as each ends", () => {
    const first = makeGate()
    const second = makeGate()
    return withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* rb.start("changed")
        yield* Deferred.await(first.taken)
        yield* Deferred.await(second.taken)
        expect(yield* rb.save(AFTER)).toEqual({
          _tag: "Running",
          blocks: [blockId("kept"), blockId("changed")],
        })
        yield* Deferred.succeed(first.open, undefined)
        yield* rb.wait("kept")
        expect((yield* rb.session).reloadHeld).toEqual({
          _tag: "Running",
          blocks: [blockId("changed")],
        })
        const { sequence } = yield* rb.session
        yield* Deferred.succeed(second.open, undefined)
        yield* rb.next("DocumentChanged", sequence)
        expect((yield* rb.session).reloadHeld).toBeUndefined()
      }),
      { scripts: { ...SCRIPTS, kept: gated(first), changed: gated(second) } },
    )
  })

  it("lets a held reload go once the runbook on disk is the one the session holds again", () => {
    const gate = makeGate()
    return withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        expect(yield* rb.save(AFTER)).toMatchObject({ _tag: "Running" })
        expect(yield* rb.save(BEFORE)).toEqual({ _tag: "Unchanged" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
        yield* Deferred.succeed(gate.open, undefined)
      }),
      { scripts: { ...SCRIPTS, kept: gated(gate) } },
    )
  })

  it("holds a runbook that is refused, saying why, until the runbook on disk is the one it holds again", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        const { sequence } = yield* rb.session
        const refused = yield* rb.save(`${BEFORE}\n\n<Run id="broken"`)
        expect(refused).toMatchObject({ _tag: "Invalid", errors: [{ code: "syntax" }] })
        if (refused._tag !== "Invalid") throw new Error("the runbook was not refused")
        expect((yield* rb.session).reloadHeld).toEqual(refused)
        expect((yield* rb.next("ReloadHeldChanged", sequence)).event).toEqual({
          _tag: "ReloadHeldChanged",
          held: refused,
        })
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)
        expect(yield* reread(rb.view.session)).toEqual(refused)
        expect((yield* rb.session).reloadHeld).toEqual(refused)
        yield* rb.write(RUNBOOK, `${BEFORE}\n\n<Nope />`)
        const other = { _tag: "Invalid", errors: [{ code: "unknownBlock" }] }
        expect(yield* reread(rb.view.session)).toMatchObject(other)
        expect((yield* rb.session).reloadHeld).toMatchObject(other)
        expect(yield* rb.save(BEFORE)).toEqual({ _tag: "Unchanged" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
      }),
    ))

  it("holds a runbook that grew past 256 KiB, naming its size and the cap, and keeps running the one it holds", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const grown = `${BEFORE}\n\n${"a".repeat(256 * 1024)}`
        const refused = yield* rb.save(grown)
        expect(refused).toMatchObject({
          _tag: "Invalid",
          errors: [{ code: "tooLarge", location: { file: RUNBOOK } }],
        })
        if (refused._tag !== "Invalid") throw new Error("the runbook was not refused")
        expect(refused.errors[0].message).toContain(`${grown.length} bytes`)
        expect((yield* rb.session).reloadHeld).toEqual(refused)
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)
        expect(statusOf((yield* rb.run("kept")).block)).toEqual(DONE)
        expect(yield* rb.save(BEFORE)).toEqual({ _tag: "Unchanged" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
      }),
      { scripts: SCRIPTS },
    ))

  it("holds a runbook that has become too slow to read, as opening it is refused, and keeps running the one it holds", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened
        yield* rb.trust
        const slow = `${BEFORE}\n\n${"- a\n".repeat(MAX_LIST_ITEMS + 1)}`
        const refused = yield* rb.save(slow)
        expect(refused).toMatchObject({
          _tag: "Invalid",
          errors: [{ code: "tooSlow", location: { file: RUNBOOK } }],
        })
        if (refused._tag !== "Invalid") throw new Error("the runbook was not refused")
        expect(refused.errors[0].message).toContain(
          `${MAX_LIST_ITEMS.toLocaleString("en-US")} list items`,
        )
        yield* rb.write(SLOW_RUNBOOK, slow)
        const opening = yield* engine.openSession({ path: SLOW_RUNBOOK })
        if (opening._tag !== "Invalid") throw new Error("the runbook was not refused at open")
        const without = ({ location: { span }, code, message, expected }: ConfigError) => ({
          code,
          message,
          expected,
          span,
        })
        expect(refused.errors.map(without)).toEqual(opening.errors.map(without))
        expect((yield* rb.session).reloadHeld).toEqual(refused)
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)
        expect(statusOf((yield* rb.run("kept")).block)).toEqual(DONE)
        expect(yield* rb.saveHeld(slow)).toEqual(refused)
        expect(yield* rb.save(BEFORE)).toEqual({ _tag: "Unchanged" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
      }),
      { scripts: SCRIPTS },
    ))

  it("holds a runbook saved with a long id, then one whose boilerplate.yml gets a long field, and the run goes on", () => {
    const gate = makeGate()
    const runbook = runbookOf(
      '<Run id="kept" command="kept" />',
      '<FileForm id="vars" path="vars.yml" />',
    )
    const long = "n".repeat(101)
    const cut = `${"n".repeat(60)}…`
    const tooLong = "is 101 characters long, and can have at most 100."
    return withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        const held = (file: string, line: number, message: string) => ({
          _tag: "Invalid" as const,
          errors: [{ code: "nameTooLong", message, location: { file, span: { start: { line } } } }],
        })

        const withId = yield* rb.save(`${runbook}\n\n<Run id="${long}" />`)
        expect(withId).toMatchObject(held(RUNBOOK, 5, `the id "${cut}" of <Run> ${tooLong}`))
        expect((yield* rb.session).reloadHeld).toMatchObject(withId)
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)

        expect(yield* rb.save(runbook)).toEqual({ _tag: "Unchanged" })
        yield* rb.write("/rb/vars.yml", `variables:\n  - name: ${long}`)
        const withField = yield* rb.reload
        expect(withField).toMatchObject(
          held(
            "/rb/vars.yml",
            2,
            `The YAML in vars.yml isn't valid: the name of the field "${cut}" ${tooLong}`,
          ),
        )
        expect((yield* rb.session).reloadHeld).toMatchObject(withField)
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)
        expect(yield* rb.status("kept")).toMatchObject({ _tag: "Running" })

        yield* Deferred.succeed(gate.open, undefined)
        expect(statusOf((yield* rb.wait("kept")).block)).toEqual(DONE)
      }),
      { scripts: { kept: gated(gate) }, files: { "/rb/vars.yml": "variables:\n  - name: region" } },
    )
  })

  const vars = (name: string) => `variables:\n  - name: ${name}`
  const LONG = "n".repeat(101)
  const refusedFor = (...files: ReadonlyArray<string>) => ({
    _tag: "Invalid",
    errors: files.map((file) => ({ code: "nameTooLong", location: { file } })),
  })
  const TWO_FORMS = runbookOf(
    '<Run id="kept" command="kept" />',
    '<FileForm id="a" path="a.yml" />',
    '<FileForm id="b" path="b.yml" />',
  )
  const TWO_FILES = { "/rb/a.yml": vars("region"), "/rb/b.yml": vars("region") }
  const reread = (session: SessionView["session"]) =>
    Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read", "reread"))

  it("takes nothing at Reload script for a file whose new field name is too long, says why, and takes it once it is mended", () =>
    withEngine(
      runbookOf('<Run id="kept" command="kept" />', '<FileForm id="vars" path="vars.yml" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("kept")
        const { hash } = yield* rb.document
        const { trust } = yield* rb.session
        yield* rb.write("/rb/vars.yml", vars(LONG))
        yield* rb.seen("vars.yml")
        const shown = (yield* rb.block("vars")).filesOnDisk
        if (shown === undefined) throw new Error("vars shows no files on disk")

        expect(yield* rb.reloadFiles("vars", shown.hash)).toMatchObject(refusedFor("/rb/vars.yml"))

        expect((yield* rb.document).hash).toBe(hash)
        expect((yield* rb.session).trust).toEqual(trust)
        expect((yield* rb.session).reloadHeld).toBeUndefined()
        expect(yield* rb.status("kept")).toEqual(DONE)
        expect((yield* rb.block("vars")).filesOnDisk).toEqual(shown)

        yield* rb.write("/rb/vars.yml", vars("zone"))
        yield* rb.seen("vars.yml")
        const mended = (yield* rb.block("vars")).filesOnDisk
        if (mended === undefined) throw new Error("vars shows no files on disk")
        expect(yield* rb.reloadFiles("vars", mended.hash)).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.block("vars")).filesOnDisk).toBeUndefined()
        expect((yield* rb.document).hash).not.toBe(hash)
      }),
      { scripts: { kept: says("kept ran", "k") }, files: { "/rb/vars.yml": vars("region") } },
    ))

  it("says that a block no longer shows what Reload script asks for, though what it shows now is refused", () =>
    withEngine(
      '<FileForm id="vars" path="vars.yml" />',
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.write("/rb/vars.yml", vars("zone"))
        yield* rb.seen("vars.yml")
        const shown = (yield* rb.block("vars")).filesOnDisk
        if (shown === undefined) throw new Error("vars shows no files on disk")
        yield* rb.write("/rb/vars.yml", vars(LONG))
        yield* rb.seen("vars.yml")
        expect(yield* rb.reloadFiles("vars", shown.hash)).toEqual({ _tag: "NotShown" })
      }),
      { files: { "/rb/vars.yml": vars("region") } },
    ))

  it("holds a reload that the files the session holds refuse, though the ones on disk parse", () => {
    const before = '<Script id="s" path="vars.yml" />'
    return withEngine(
      before,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.write("/rb/vars.yml", vars("region"))

        const saved = yield* rb.saveHeld(
          runbookOf(before, '<FileForm id="vars" path="vars.yml" />'),
        )

        expect(saved).toMatchObject(refusedFor("/rb/vars.yml"))
        expect((yield* rb.session).reloadHeld).toMatchObject(refusedFor("/rb/vars.yml"))
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)
      }),
      { files: { "/rb/vars.yml": vars(LONG) } },
    )
  })

  it("refuses Reload script on the second block that names a file, with the one error of the first", () =>
    withEngine(
      runbookOf('<FileForm id="a" path="vars.yml" />', '<FileForm id="b" path="vars.yml" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        const { hash } = yield* rb.document
        const onSecond = Effect.gen(function* () {
          yield* rb.seen("vars.yml")
          const shown = (yield* rb.block("b")).filesOnDisk
          if (shown === undefined) throw new Error("b shows no files on disk")
          return yield* rb.reloadFiles("b", shown.hash)
        })
        const oneOfTheFirst = {
          _tag: "Invalid",
          errors: [{ code: "nameTooLong", location: { block: { id: "a" } } }],
        }

        yield* rb.write("/rb/vars.yml", vars(LONG))
        const refused = yield* onSecond
        expect(refused).toMatchObject(oneOfTheFirst)
        expect(refused._tag === "Invalid" ? refused.errors : []).toHaveLength(1)
        expect((yield* rb.document).hash).toBe(hash)

        expect(yield* reread(rb.view.session)).toMatchObject(oneOfTheFirst)
        expect((yield* rb.session).reloadHeld).toMatchObject(oneOfTheFirst)

        yield* rb.write("/rb/vars.yml", vars("zone"))
        expect(yield* onSecond).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
        expect((yield* rb.document).hash).not.toBe(hash)
      }),
      { files: { "/rb/vars.yml": vars("region") } },
    ))

  it("lets a View > Reload's refusal for a file go once Reload script took the file mended", () =>
    withEngine(
      runbookOf('<FileForm id="vars" path="vars.yml" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.write("/rb/vars.yml", vars(LONG))
        yield* rb.seen("vars.yml")
        expect(yield* reread(rb.view.session)).toMatchObject(refusedFor("/rb/vars.yml"))
        yield* rb.write("/rb/vars.yml", vars("zone"))
        yield* rb.seen("vars.yml")
        const shown = (yield* rb.block("vars")).filesOnDisk
        if (shown === undefined) throw new Error("vars shows no files on disk")
        const { sequence } = yield* rb.session

        expect(yield* rb.reloadFiles("vars", shown.hash)).toEqual({ _tag: "Reloaded" })

        expect((yield* rb.session).reloadHeld).toBeUndefined()
        const held = yield* rb.next("ReloadHeldChanged", sequence)
        expect(held.event).toEqual({ _tag: "ReloadHeldChanged" })
      }),
      { files: { "/rb/vars.yml": vars("region") } },
    ))

  it("takes a block's files at Reload script while another block's file has a long name, and keeps a refusal for that other file", () =>
    withEngine(
      TWO_FORMS,
      Effect.gen(function* () {
        const rb = yield* opened
        const reloadScript = (block: string) =>
          Effect.gen(function* () {
            const shown = (yield* rb.block(block)).filesOnDisk
            if (shown === undefined) throw new Error(`${block} shows no files on disk`)
            return yield* rb.reloadFiles(block, shown.hash)
          })
        yield* rb.write("/rb/a.yml", vars("zone"))
        yield* rb.write("/rb/b.yml", vars(LONG))
        yield* rb.seen("a.yml", "b.yml")
        const other = (yield* rb.block("b")).filesOnDisk

        expect(yield* reloadScript("a")).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.block("a")).filesOnDisk).toBeUndefined()
        expect((yield* rb.block("b")).filesOnDisk).toEqual(other)
        expect((yield* rb.session).reloadHeld).toBeUndefined()

        yield* rb.write("/rb/a.yml", vars("size"))
        yield* rb.seen("a.yml")
        expect(yield* reread(rb.view.session)).toMatchObject(refusedFor("/rb/b.yml"))
        const held = (yield* rb.session).reloadHeld

        expect(yield* reloadScript("a")).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.session).reloadHeld).toEqual(held)
      }),
      { files: TWO_FILES },
    ))

  it("leaves in a refusal only the files that Reload script has not taken", () => {
    const gate = makeGate()
    return withEngine(
      TWO_FORMS,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const mend = (block: string) =>
          Effect.gen(function* () {
            yield* rb.write(`/rb/${block}.yml`, vars("zone"))
            yield* rb.seen(`${block}.yml`)
            const shown = (yield* rb.block(block)).filesOnDisk
            if (shown === undefined) throw new Error(`${block} shows no files on disk`)
            return yield* rb.reloadFiles(block, shown.hash)
          })
        yield* rb.write("/rb/a.yml", vars(LONG))
        yield* rb.write("/rb/b.yml", vars(LONG))
        yield* rb.seen("a.yml", "b.yml")
        expect(yield* reread(rb.view.session)).toMatchObject(refusedFor("/rb/a.yml", "/rb/b.yml"))

        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        expect(yield* mend("a")).toMatchObject({ _tag: "Running" })
        expect((yield* rb.session).reloadHeld).toMatchObject(refusedFor("/rb/a.yml", "/rb/b.yml"))
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("kept")

        expect(yield* mend("a")).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.session).reloadHeld).toMatchObject(refusedFor("/rb/b.yml"))
        expect(yield* mend("b")).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
      }),
      { scripts: { kept: gated(gate) }, files: TWO_FILES },
    )
  })

  it("holds a runbook it cannot read, saying why, until it takes one", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.remove(RUNBOOK)
        const unread = { _tag: "Unreadable", message: `There is no file at ${RUNBOOK}.` } as const
        expect(yield* rb.reload).toEqual(unread)
        expect((yield* rb.session).reloadHeld).toEqual(unread)
        expect(yield* rb.save(AFTER)).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
      }),
    ))

  it("drops the hold on a runbook it couldn't read once it can be read, also with other text, where nothing reloads it", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const engine = yield* Engine
        const files = yield* FileSystem
        const reloads = yield* RunbookReloads
        const result = yield* engine.openSession({ path: RUNBOOK, watch: "notice" })
        if (result._tag !== "Opened") throw new Error("the runbook did not open")
        const { session } = result.session
        const view = engine.getSession({ session })
        yield* Effect.sleep("1 second")
        yield* files.rm(RUNBOOK)
        yield* files.writeFile(RUNBOOK, BEFORE, { mode: 0o000 })
        yield* reloads.reload(session, "read", "watcher")
        yield* Effect.sleep("1 second")
        expect((yield* view).reloadHeld).toMatchObject({ _tag: "Unreadable" })

        yield* files.rm(RUNBOOK)
        yield* files.writeFile(RUNBOOK, AFTER, { mode: 0o644 })
        yield* Effect.sleep("1 second")

        expect((yield* view).runbookOnDisk).toMatchObject({ _tag: "Changed" })
        expect((yield* view).reloadHeld).toBeUndefined()
      }),
    ))

  it("tells once of a read that keeps failing the same way, and of each save with the same errors", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        const files = yield* FileSystem
        const recording = yield* rb.record
        const { sequence } = yield* rb.session
        yield* files.rm(RUNBOOK)
        yield* files.writeFile(RUNBOOK, BEFORE, { mode: 0o000 })
        expect(yield* rb.reload).toMatchObject({ _tag: "Unreadable" })
        expect(yield* rb.reload).toMatchObject({ _tag: "Unreadable" })
        const unread = (yield* rb.session).sequence
        yield* files.rm(RUNBOOK)
        yield* files.writeFile(RUNBOOK, "<Nope />", { mode: 0o644 })
        expect(yield* rb.reload).toMatchObject({ _tag: "Invalid" })
        expect(yield* rb.reload).toMatchObject({ _tag: "Invalid" })
        yield* rb.close

        const events = yield* Fiber.join(recording)
        const told = (since: number | undefined) =>
          after(events, since).filter((event) => event === "ReloadHeldChanged").length
        expect([told(sequence) - told(unread), told(unread)]).toEqual([1, 2])
      }),
    ))

  it("changes nothing when the runbook on disk is the one the session holds", () =>
    withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.trust
        const { sequence } = yield* rb.session
        expect(yield* rb.save(BEFORE)).toEqual({ _tag: "Unchanged" })
        yield* rb.close
        expect(after(yield* Fiber.join(recording), sequence)).toEqual(["SessionClosed"])
      }),
    ))

  it("keeps a credential block that is as it was signed in on the provider it opened, starts a changed one over from its login, and starts a new one", () => {
    const providers = providersOf({ cloud: finds })
    return withEngine(
      runbookOf(
        '<CloudLogin id="cloud" account="111" />',
        '<CloudLogin id="regional" account="111" region="eu-west-1" />',
        '<CloudLogin id="dropped" account="111" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        for (const block of ["cloud", "regional", "dropped"])
          expect(statusOf((yield* rb.wait(block)).block)).toEqual(DONE)
        const before = providers.calls.length
        const opensBefore = providers.opens.length

        yield* rb.save(
          runbookOf(
            '<Run id="first" command="kept" />',
            '<CloudLogin id="cloud" account="111" />',
            '<CloudLogin id="regional" account="111" region="us-east-1" />',
            '<CloudLogin id="joined" account="111" />',
          ),
        )
        expect(statusOf((yield* rb.wait("regional")).block)).toEqual(DONE)
        expect(statusOf((yield* rb.wait("joined")).block)).toEqual(DONE)

        const cloud = asCredential(yield* rb.block("cloud"))
        expect([cloud.status, cloud.outputs]).toEqual([
          DONE,
          { account: { _tag: "Shown", value: "111" } },
        ])
        const since = providers.calls.slice(before)
        expect(since.filter(({ block }) => block === "cloud")).toEqual([])
        expect(providers.opens.slice(opensBefore)).toEqual([
          "close regional",
          "close dropped",
          "open regional",
          "open joined",
        ])
        expect(
          since.filter(({ block }) => block === "regional").map(({ method }) => method),
        ).toEqual(["open", "describe", "detect", "env"])
        const [open, , detect] = since.filter(({ block }) => block === "regional")
        expect(open?.args[1]).toMatchObject({ settings: { defaultRegion: "us-east-1" } })
        expect(detect?.args[0]).toMatchObject([{ kind: "values", from: "regional" }])
      }),
      { providers, scripts: SCRIPTS },
    )
  })

  it("starts a block over when a file it names changed, and keeps one whose files are as they were", () =>
    withEngine(
      runbookOf(
        '<Run id="deploy" command="kept" path="deploy.sh" outputs={["out"]} />',
        '<Run id="check" command="kept" path="check.sh" outputs={["out"]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.run("check")
        yield* rb.write("/rb/deploy.sh", "echo deploying again\n")
        expect(yield* rb.reload).toEqual({ _tag: "Reloaded" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        expect(yield* rb.status("check")).toEqual(DONE)
      }),
      {
        scripts: SCRIPTS,
        files: { "/rb/deploy.sh": "echo deploying\n", "/rb/check.sh": "echo checking\n" },
      },
    ))

  it("goes by the files a block had at the last reload: a run of a changed file starts over once the file is put back, and resumes with the file it ran", async () => {
    const database = memorySessionDatabase()
    const runbook = '<Run id="deploy" command="kept" path="deploy.sh" outputs={["out"]} />'
    const [first, second] = ["echo first\n", "echo second\n"]
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", second)
        expect(yield* rb.reload).toEqual({ _tag: "Reloaded" })
        yield* rb.run("deploy")
        yield* rb.write("/rb/deploy.sh", first)
        expect(yield* rb.reload).toEqual({ _tag: "Reloaded" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.write("/rb/deploy.sh", second)
        yield* rb.reload
        yield* rb.run("deploy")
        yield* rb.close
      }),
      { scripts: SCRIPTS, database, files: { "/rb/deploy.sh": first } },
    )
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(rb.view.resumed?.problems).toEqual([{ _tag: "RunbookChanged", blocks: [] }])
        expect(yield* rb.status("deploy")).toEqual(DONE)
      }),
      { scripts: SCRIPTS, database, files: { "/rb/deploy.sh": second } },
    )
  })

  it("saves what its blocks hold against the new runbook, and not trust: opening the runbook again resumes the runs, and asks for trust", async () => {
    const database = memorySessionDatabase()
    const opening = runbookOf(
      '<Run id="kept" command="kept" outputs={["out"]} />',
      '<Run id="removed" command="removed" outputs={["out"]} />',
    )
    const saved = runbookOf(
      '<Run id="kept" command="kept" outputs={["out"]} />',
      '<Run id="added" command="kept" outputs={["out"]} />',
    )
    await withEngine(
      opening,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("kept")
        yield* rb.run("removed")
        yield* rb.save(saved)
        expect((yield* rb.session).trust.trusted).toBe(true)
        yield* rb.close
      }),
      { scripts: SCRIPTS, database },
    )
    expect(database.events().filter(({ block }) => block === "removed")).toEqual([])
    await withEngine(
      saved,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(rb.view.trust.trusted).toBe(false)
        expect(rb.view.resumed?.problems).toEqual([{ _tag: "RunbookChanged", blocks: [] }])
        expect(yield* rb.status("kept")).toEqual(DONE)
      }),
      { scripts: SCRIPTS, database },
    )
  })

  it("drops the values entered in place of outputs that a block the runbook no longer has saved", async () => {
    const database = memorySessionDatabase()
    const kept = '<Run id="kept" command="kept" outputs={["out"]} />'
    const result = await withEngine(
      runbookOf(
        kept,
        '<Script id="removed" path="deploy.sh" env={{ OUT: "{{ .outputs.kept.out }}" }} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.enter("removed", "kept", "out", "typed-SECRET")
        const saved = database.events().filter(({ block }) => block === "removed")
        yield* rb.save(runbookOf(kept))
        return { saved, left: database.events().filter(({ block }) => block === "removed") }
      }),
      { scripts: SCRIPTS, database, files: { "/rb/deploy.sh": "echo deploying\n" } },
    )
    expect(result.saved.map(({ kind }) => kind)).toEqual(["entered"])
    expect(result.left).toEqual([])
  })

  it("reloads when the database refuses to drop what it saved of a block the runbook no longer has", async () => {
    const database = memorySessionDatabase()
    const kept = '<Run id="kept" command="kept" outputs={["out"]} />'
    const result = await withEngine(
      runbookOf(kept, '<Run id="removed" command="removed" outputs={["out"]} />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("removed")
        database.failing.add("deleteEvent")
        return yield* rb.save(runbookOf(kept))
      }),
      { scripts: SCRIPTS, database },
    )
    expect(result).toEqual({ _tag: "Reloaded" })
  })

  it("drops what it saved of a block the runbook no longer has on its next update, when the database refused it at the reload", async () => {
    const database = memorySessionDatabase()
    const kept = '<Run id="kept" command="kept" outputs={["out"]} />'
    const left = await withEngine(
      runbookOf(kept, '<Run id="removed" command="removed" outputs={["out"]} />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("removed")
        database.failing.add("deleteEvent")
        yield* rb.save(runbookOf(kept))
        database.failing.delete("deleteEvent")
        yield* rb.run("kept")
        return database.events().filter(({ block }) => block === "removed")
      }),
      { scripts: SCRIPTS, database },
    )
    expect(left).toEqual([])
  })

  it("saves a block a reload brought back again once the drop of what it saved before goes in", async () => {
    const database = memorySessionDatabase()
    const other = formOf("other", ["note"])
    const both = runbookOf(formOf("back", ["region"]), other)
    const saved = await withEngine(
      both,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("back", { region: "eu-west-1" })
        database.failing.add("deleteEvent")
        yield* rb.save(other)
        yield* rb.save(both)
        database.failing.delete("deleteEvent")
        yield* rb.set("other", { note: "a" })
        yield* rb.set("other", { note: "b" })
        return database.events().some(({ block, kind }) => block === "back" && kind === "values")
      }),
      { database },
    )
    expect(saved).toBe(true)
  })

  it("says the session is saved again once a reload leaves nothing the database refused, though it saves nothing", async () => {
    const database = memorySessionDatabase()
    const notes = (text: string) => `# Notes\n\n${text}`
    const found = await withEngine(
      notes("Before."),
      Effect.gen(function* () {
        const rb = yield* opened
        database.failing.add("putSession")
        yield* rb.trust
        const refused = (yield* rb.session).notSaved
        database.failing.delete("putSession")
        yield* rb.save(notes("After."))
        return { refused, after: (yield* rb.session).notSaved }
      }),
      { database },
    )
    expect(found.refused).toEqual({ message: expect.stringContaining("could not putSession") })
    expect(found.after).toBeUndefined()
  })

  it("says the session is saved again once a reload removes the block whose save the database refused", async () => {
    const database = memorySessionDatabase()
    const found = await withEngine(
      runbookOf(formOf("form", ["region"]), "Done."),
      Effect.gen(function* () {
        const rb = yield* opened
        database.failing.add("putEvent")
        yield* rb.set("form", { region: "eu-west-1" })
        const refused = (yield* rb.session).notSaved
        yield* rb.save("Done.")
        return { refused, after: (yield* rb.session).notSaved }
      }),
      { database },
    )
    expect(found.refused).toEqual({ message: expect.stringContaining("could not putEvent") })
    expect(found.after).toBeUndefined()
  })

  it("saves a block it keeps against the new runbook when a save against the old one ends after the reload", async () => {
    const gate = makeGate()
    const database = memorySessionDatabase()
    const saving = makeHold()
    const kept = '<Run id="kept" command="kept" outputs={["out"]} />'
    const saved = runbookOf(kept, "Saved.")
    await withEngine(
      kept,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        database.holding.set("putEvent", saving)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Deferred.await(saving.reached)
        const reloading = yield* Effect.forkChild(rb.save(saved))
        for (let tries = 0; (yield* rb.session).trust.hash === rb.view.trust.hash; tries++) {
          if (tries === 2_000) return yield* Effect.die(new Error("The reload never came."))
          yield* Effect.sleep("1 millis")
        }
        database.holding.delete("putEvent")
        yield* Deferred.succeed(saving.release, undefined)
        expect(yield* Fiber.join(reloading)).toEqual({ _tag: "Reloaded" })
        yield* rb.close
      }),
      {
        scripts: {
          ...SCRIPTS,
          kept: (input) => Stream.concat(gated(gate)(input), says("ran", "k")(input)),
        },
        database,
      },
    )
    await withEngine(
      saved,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("kept")).toEqual(DONE)
      }),
      { scripts: SCRIPTS, database },
    )
  })

  it("saves the reloaded runbook's hash as trusted once a person trusts it", async () => {
    const database = memorySessionDatabase()
    const saved = `${BEFORE}\n\nSaved.`
    await withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.save(saved)
        yield* rb.trust
        yield* rb.close
      }),
      { scripts: SCRIPTS, database },
    )
    await withEngine(
      saved,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(rb.view.trust.trusted).toBe(true)
        expect(rb.view.resumed?.problems).toEqual([])
      }),
      { scripts: SCRIPTS, database },
    )
  })

  it("saves the reloaded runbook's hash as trusted once a person trusts it again, though it stayed trusted", async () => {
    const database = memorySessionDatabase()
    const saved = `${BEFORE}\n\nSaved.`
    await withEngine(
      BEFORE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.save(saved)
        yield* rb.trust
        yield* rb.close
      }),
      { scripts: SCRIPTS, database },
    )
    await withEngine(
      saved,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(rb.view.trust.trusted).toBe(true)
        expect(rb.view.resumed?.problems).toEqual([])
      }),
      { scripts: SCRIPTS, database },
    )
  })
})

const printsFile =
  (path: string): Script =>
  (input) =>
    Stream.make({ _tag: "Output", key: "out", value: input.files.get(path) ?? "(none)" })

const FILES_RUNBOOK = runbookOf(
  '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
  '<Run id="check" command="check" path="check.sh" outputs={["out"]} />',
)
const FILES = { "/rb/deploy.sh": "echo deploy\n", "/rb/check.sh": "echo check\n" }
const FILE_SCRIPTS = { deploy: printsFile("deploy.sh"), check: printsFile("check.sh") }

const printsBytes =
  (path: string): Script =>
  (input) => {
    const file = input.fileBytes.get(path)
    const value =
      file === undefined
        ? "(none)"
        : `${Buffer.from(file.bytes).toString("hex")} ${file.mode.toString(8)}`
    return Stream.make({ _tag: "Output", key: "out", value })
  }

const ranWith = (view: BlockView) => asTask(view).outputs["out"]

describe("a block's files on disk", () => {
  const WITH_KEPT = runbookOf(FILES_RUNBOOK, '<Run id="kept" command="kept" />')
  const BROKEN = `${WITH_KEPT}\n\n<div title="unclosed"`
  /** Each reload reads the runbook changed, or, marked, saved with an error, deleted or as it was. */
  const changedWhileKeptRuns = (
    ...reloads: ReadonlyArray<
      readonly [ReloadFilesFrom, ReloadBy, ("broken" | "gone" | "as it was")?]
    >
  ) => {
    const gate = makeGate()
    return withEngine(
      WITH_KEPT,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        const { sequence } = yield* rb.session
        yield* rb.write("/rb/deploy.sh", "echo deploy\necho again\n")
        yield* rb.write(RUNBOOK, `${WITH_KEPT}\n\nChanged.`)
        for (const [files, by, saved] of reloads) {
          const text =
            saved === "broken"
              ? BROKEN
              : saved === "as it was"
                ? WITH_KEPT
                : `${WITH_KEPT}\n\nChanged.`
          yield* rb.write(RUNBOOK, text)
          if (saved === "gone") yield* rb.remove(RUNBOOK)
          expect(yield* (yield* RunbookReloads).reload(rb.view.session, files, by)).toMatchObject(
            saved === "broken"
              ? { _tag: "Invalid" }
              : saved === "gone"
                ? { _tag: "Unreadable" }
                : { _tag: "Running", blocks: [blockId("kept")] },
          )
        }
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.next("DocumentChanged", sequence)
        const { trust } = yield* rb.session
        const { hash } = yield* rb.document
        yield* rb.trust
        const deploy = yield* rb.run("deploy")
        return {
          trust: trust.trusted ? "kept" : trust.hash === hash ? "asked" : "asked of another hash",
          ran: ranWith(deploy.block),
          shownOnDisk: deploy.block.filesOnDisk !== undefined,
        }
      }),
      { scripts: { ...FILE_SCRIPTS, kept: gated(gate) }, files: FILES },
    )
  }
  const READ = {
    trust: "asked",
    ran: { _tag: "Shown", value: "echo deploy\necho again\n" },
    shownOnDisk: false,
  } as const

  it("keeps a person's View > Reload, held while a block runs, through a watcher's reload in the wait: once the run ends it asks for trust again and reads the files the blocks name afresh, under --disable-live-file-reload too", async () => {
    expect(await changedWhileKeptRuns(["read", "reread"], ["held", "watcher"])).toEqual(READ)
    expect(await changedWhileKeptRuns(["read", "reread"], ["read", "watcher"])).toEqual(READ)
    expect(await changedWhileKeptRuns(["held", "watcher"], ["read", "reread"])).toEqual(READ)
  })

  it("keeps a person's View > Reload, held while a block runs, through a watcher's reload of a runbook saved with an error and then fixed: once the run ends it asks for trust again and reads the files the blocks name afresh", async () => {
    expect(
      await changedWhileKeptRuns(
        ["read", "reread"],
        ["held", "watcher", "broken"],
        ["held", "watcher"],
      ),
    ).toEqual(READ)
  })

  it("keeps a person's View > Reload held while a block runs until a reload applies, through any run of watcher reloads in the wait, saved with errors or not", async () => {
    expect(
      await changedWhileKeptRuns(
        ["read", "reread"],
        ["held", "watcher", "broken"],
        ["held", "watcher", "broken"],
        ["held", "watcher"],
        ["read", "watcher", "broken"],
        ["held", "watcher"],
        ["held", "watcher"],
      ),
    ).toEqual(READ)
    expect(
      await changedWhileKeptRuns(
        ["read", "reread", "broken"],
        ["held", "watcher"],
        ["held", "watcher", "broken"],
        ["held", "watcher"],
      ),
    ).toEqual(READ)
  })

  it("keeps a person's View > Reload held while a block runs through a watcher's reload that finds the runbook deleted, or that held a deleted one itself", async () => {
    expect(
      await changedWhileKeptRuns(
        ["read", "reread"],
        ["held", "watcher", "gone"],
        ["held", "watcher"],
      ),
    ).toEqual(READ)
    expect(await changedWhileKeptRuns(["read", "reread", "gone"], ["held", "watcher"])).toEqual(
      READ,
    )
  })

  it("keeps a person's View > Reload held while a block runs when runbook.mdx is saved as it was but a file a block names changed", async () => {
    expect(
      await changedWhileKeptRuns(["read", "reread"], ["held", "watcher", "as it was"]),
    ).toEqual(READ)
  })

  it("lets a person's View > Reload go once what is on disk is what the session holds again, while a block runs or not: the next watcher's reload keeps trust, and the files the session held", async () => {
    const backThenChanged = (runs: boolean, first: string) => {
      const gate = makeGate()
      return withEngine(
        WITH_KEPT,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.trust
          if (runs) {
            yield* rb.start("kept")
            yield* Deferred.await(gate.taken)
          }
          const { sequence } = yield* rb.session
          yield* rb.write(RUNBOOK, first)
          yield* (yield* RunbookReloads).reload(rb.view.session, "read", "reread")
          expect(yield* rb.saveHeld(WITH_KEPT)).toEqual({ _tag: "Unchanged" })
          yield* rb.write("/rb/deploy.sh", "echo deploy\necho again\n")
          expect(yield* rb.saveHeld(`${WITH_KEPT}\n\nChanged.`)).toMatchObject({
            _tag: runs ? "Running" : "Reloaded",
          })
          yield* Deferred.succeed(gate.open, undefined)
          yield* rb.next("DocumentChanged", sequence)
          const { trust, reloadHeld } = yield* rb.session
          yield* rb.trust
          return {
            trusted: trust.trusted,
            reloadHeld,
            ran: ranWith((yield* rb.run("deploy")).block),
          }
        }),
        { scripts: { ...FILE_SCRIPTS, kept: gated(gate) }, files: FILES },
      )
    }
    const KEPT = {
      trusted: true,
      reloadHeld: undefined,
      ran: { _tag: "Shown", value: "echo deploy\n" },
    } as const
    expect(await backThenChanged(true, `${WITH_KEPT}\n\nChanged.`)).toEqual(KEPT)
    expect(await backThenChanged(true, BROKEN)).toEqual(KEPT)
    expect(await backThenChanged(true, WITH_KEPT)).toEqual(KEPT)
    expect(await backThenChanged(false, BROKEN)).toEqual(KEPT)
  })

  it("withdraws what an agent asked to run when a person's View > Reload, held while a block runs and saved over in the wait, applies, and runs nothing until the person trusts the runbook again", () => {
    const gate = makeGate()
    const ran: string[] = []
    return withEngine(
      WITH_KEPT,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        const asked = yield* Effect.provideService(rb.start("deploy"), Caller, { origin: "agent" })
        if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
        const { approval } = asked
        const { sequence } = yield* rb.session
        yield* rb.write(RUNBOOK, `${WITH_KEPT}\n\nChanged.`)
        yield* (yield* RunbookReloads).reload(rb.view.session, "read", "reread")
        expect(yield* rb.save(`${WITH_KEPT}\n\nChanged again.`)).toMatchObject({ _tag: "Running" })
        expect((yield* rb.task("deploy")).approval?.approval).toBe(approval)
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.next("DocumentChanged", sequence)
        const approved = engine.resolveApproval({
          session: rb.view.session,
          approval,
          approve: true,
        })
        expect(yield* Effect.flip(approved)).toEqual(new UnknownApproval({ approval }))
        expect(yield* rb.start("deploy")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
        })
        expect(ran).toEqual([])
        yield* rb.trust
        yield* rb.run("deploy")
        expect(ran).toEqual(["deploy"])
      }),
      {
        scripts: {
          kept: gated(gate),
          deploy: () => {
            ran.push("deploy")
            return Stream.empty
          },
        },
        files: FILES,
        settings: { agentAccess: true },
      },
    )
  })

  const rereadThenWatched = (rereadBroken: boolean) =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        const reload = (files: ReloadFilesFrom, by: ReloadBy) =>
          Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(rb.view.session, files, by))
        const outcome = Effect.gen(function* () {
          const { trust } = yield* rb.session
          yield* rb.trust
          const deploy = yield* rb.run("deploy")
          return {
            trust: trust.trusted ? "kept" : "asked",
            ran: ranWith(deploy.block),
            shownOnDisk: deploy.block.filesOnDisk !== undefined,
          }
        })
        yield* rb.write("/rb/deploy.sh", "echo deploy\necho again\n")
        yield* rb.write(
          RUNBOOK,
          rereadBroken
            ? `${FILES_RUNBOOK}\n\n<div title="unclosed"`
            : `${FILES_RUNBOOK}\n\nChanged.`,
        )
        const reread = (yield* reload("read", "reread"))._tag
        yield* rb.write(RUNBOOK, `${FILES_RUNBOOK}\n\nChanged.`)
        const watched = rereadBroken ? (yield* reload("held", "watcher"))._tag : "none"
        const first = yield* outcome
        yield* rb.write("/rb/deploy.sh", "echo deploy\necho a third time\n")
        yield* rb.write(RUNBOOK, `${FILES_RUNBOOK}\n\nChanged twice.`)
        const later = (yield* reload("held", "watcher"))._tag
        return { reread, watched, first, later, next: yield* outcome }
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    )

  it("with no run going, takes a watcher's reload after a person's View > Reload of a runbook saved with an error as the View > Reload, asking for trust and reading the files afresh, and the next watcher's reload as its own", async () => {
    const KEPT = {
      trust: "kept",
      ran: { _tag: "Shown", value: "echo deploy\necho again\n" },
      shownOnDisk: true,
    } as const
    expect(await rereadThenWatched(true)).toEqual({
      reread: "Invalid",
      watched: "Reloaded",
      first: READ,
      later: "Reloaded",
      next: KEPT,
    })
    expect(await rereadThenWatched(false)).toEqual({
      reread: "Reloaded",
      watched: "none",
      first: READ,
      later: "Reloaded",
      next: KEPT,
    })
  })

  it("keeps a watcher's reload held while a block runs as it was: once the run ends it keeps trust, and under --disable-live-file-reload the files the session held", async () => {
    expect(await changedWhileKeptRuns(["held", "watcher"], ["held", "watcher"])).toEqual({
      trust: "kept",
      ran: { _tag: "Shown", value: "echo deploy\n" },
      shownOnDisk: true,
    })
    expect(await changedWhileKeptRuns(["read", "watcher"])).toEqual({
      trust: "kept",
      ran: { _tag: "Shown", value: "echo deploy\necho again\n" },
      shownOnDisk: false,
    })
  })

  it("gives a run the bytes of the file it names and its permission bits, as the session holds them, and the file it reloaded", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        const fs = yield* FileSystem
        yield* rb.trust
        expect(ranWith((yield* rb.run("deploy")).block)).toEqual({
          _tag: "Shown",
          value: `${Buffer.from("echo deploy\n").toString("hex")} 644`,
        })
        yield* fs.rm("/rb/deploy.sh")
        yield* fs.writeFile("/rb/deploy.sh", Buffer.from([0x00, 0xff, 0x0a]), { mode: 0o755 })
        yield* rb.seen("deploy.sh")
        expect(ranWith((yield* rb.run("deploy")).block)).toEqual({
          _tag: "Shown",
          value: `${Buffer.from("echo deploy\n").toString("hex")} 644`,
        })
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        expect(ranWith((yield* rb.run("deploy")).block)).toEqual({
          _tag: "Shown",
          value: "00ff0a 755",
        })
      }),
      { scripts: { ...FILE_SCRIPTS, deploy: printsBytes("deploy.sh") }, files: FILES },
    ))

  it("shows how a file a block names differs on disk once the watcher reads it, on that block alone, and runs the text the session holds", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.trust
        const { sequence } = yield* rb.session
        yield* rb.write("/rb/deploy.sh", "echo deploy\necho again\n")
        yield* rb.seen("deploy.sh")

        expect((yield* rb.block("deploy")).filesOnDisk?.files).toEqual([
          {
            _tag: "Changed",
            path: toPath("deploy.sh"),
            change: "modified",
            hunks: [
              {
                heldLine: 1,
                diskLine: 1,
                lines: [
                  { kind: "context", text: "echo deploy" },
                  { kind: "addition", text: "echo again" },
                ],
              },
            ],
          },
        ])
        expect((yield* rb.block("check")).filesOnDisk).toBeUndefined()
        expect(ranWith(asTask((yield* rb.run("deploy")).block))).toEqual({
          _tag: "Shown",
          value: "echo deploy\n",
        })
        yield* rb.close
        expect(
          after(yield* Fiber.join(recording), sequence).filter((tag) =>
            tag.startsWith("FilesOnDisk"),
          ),
        ).toEqual(["FilesOnDiskChanged deploy"])
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("saves no trust for files a person takes over a runbook the watcher reloaded: opening it again asks for trust", async () => {
    const database = memorySessionDatabase()
    const edited = `${FILES_RUNBOOK}\n\nEdited.`
    await withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.save(edited)
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        const { hash } = yield* rb.document
        expect((yield* rb.session).trust).toEqual({ trusted: true, hash })
        yield* rb.close
      }),
      { scripts: FILE_SCRIPTS, files: FILES, database },
    )
    await withEngine(
      edited,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(rb.view.trust.trusted).toBe(false)
        expect(rb.view.resumed?.problems).toEqual([{ _tag: "RunbookChanged", blocks: [] }])
      }),
      { scripts: FILE_SCRIPTS, files: { ...FILES, "/rb/deploy.sh": "echo deploy v2\n" }, database },
    )
  })

  it("saves the hash a person chose with ReloadFiles as trusted: opening the runbook again resumes it trusted, with its runs", async () => {
    const database = memorySessionDatabase()
    await withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("check")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        yield* rb.close
      }),
      { scripts: FILE_SCRIPTS, files: FILES, database },
    )
    await withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(rb.view.trust.trusted).toBe(true)
        expect(rb.view.resumed?.problems).toEqual([])
        expect(yield* rb.status("check")).toEqual(DONE)
      }),
      { scripts: FILE_SCRIPTS, files: { ...FILES, "/rb/deploy.sh": "echo deploy v2\n" }, database },
    )
  })

  it("takes the files at the hash it showed: the block starts over with them, and the session stays trusted for the new hash", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.run("check")
        const recording = yield* rb.record
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const { sequence } = yield* rb.session
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")

        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })

        const deploy = yield* rb.task("deploy")
        expect([deploy.status, deploy.filesOnDisk]).toEqual([{ _tag: "Idle" }, undefined])
        expect(yield* rb.status("check")).toEqual(DONE)
        const { hash } = yield* rb.document
        expect(hash).not.toBe(rb.view.trust.hash)
        expect((yield* rb.session).trust).toEqual({ trusted: true, hash })
        expect(ranWith(asTask((yield* rb.run("deploy")).block))).toEqual({
          _tag: "Shown",
          value: "echo deploy v2\n",
        })
        yield* rb.close
        expect(after(yield* Fiber.join(recording), sequence).slice(0, 5)).toEqual([
          "OutputsWithdrawn deploy",
          "DocumentChanged",
          "TrustChanged",
          "FilesOnDiskChanged deploy",
          "BlockStatusChanged deploy",
        ])
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("takes nothing for a block that shows no files on disk, or at a hash it no longer shows", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        expect(yield* rb.reloadFiles("deploy", rb.view.trust.hash)).toEqual({ _tag: "NotShown" })
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const first = (yield* rb.block("deploy")).filesOnDisk?.hash
        yield* rb.write("/rb/deploy.sh", "echo deploy v3\n")
        yield* rb.seen("deploy.sh")
        const latest = (yield* rb.block("deploy")).filesOnDisk?.hash
        expect(latest).not.toBe(first)
        if (first === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", first)).toEqual({ _tag: "NotShown" })
        expect((yield* rb.document).hash).toBe(rb.view.trust.hash)
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("takes the bytes it showed, not what is on disk by the time it takes them", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", "echo shown\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        yield* rb.write("/rb/deploy.sh", "echo later\n")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        expect(ranWith(asTask((yield* rb.run("deploy")).block))).toEqual({
          _tag: "Shown",
          value: "echo shown\n",
        })
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("takes nothing while a block runs, and names the blocks running", () => {
    const gate = makeGate()
    return withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("check")
        yield* Deferred.await(gate.taken)
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({
          _tag: "Running",
          blocks: [blockId("check")],
        })
        expect((yield* rb.block("deploy")).filesOnDisk).toEqual(shown)
        yield* Deferred.succeed(gate.open, undefined)
      }),
      { scripts: { ...FILE_SCRIPTS, check: gated(gate) }, files: FILES },
    )
  })

  it("takes only the files of the block it is asked for: another block keeps showing its own", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.write("/rb/check.sh", "echo check v2\n")
        yield* rb.seen("deploy.sh", "check.sh")
        const check = (yield* rb.block("check")).filesOnDisk
        const deploy = (yield* rb.block("deploy")).filesOnDisk
        if (deploy === undefined || check === undefined) throw new Error("no files on disk")
        expect(yield* rb.reloadFiles("deploy", deploy.hash)).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.block("deploy")).filesOnDisk).toBeUndefined()
        expect((yield* rb.block("check")).filesOnDisk).toEqual(check)
        expect(ranWith(asTask((yield* rb.run("check")).block))).toEqual({
          _tag: "Shown",
          value: "echo check\n",
        })
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("stops showing a file once it is on disk as the session holds it again", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        const { sequence } = yield* rb.session
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        yield* rb.seen("deploy.sh")
        yield* rb.write("/rb/deploy.sh", FILES["/rb/deploy.sh"])
        yield* rb.seen("deploy.sh")
        expect((yield* rb.block("deploy")).filesOnDisk).toBeUndefined()
        yield* rb.close
        expect(
          after(yield* Fiber.join(recording), sequence).filter((tag) =>
            tag.startsWith("FilesOnDisk"),
          ),
        ).toEqual(["FilesOnDiskChanged deploy", "FilesOnDiskChanged deploy"])
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("shows a file a block names that was missing when the runbook opened, and taking it configures the block", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Misconfigured" })
        yield* rb.write("/rb/deploy.sh", "echo deploy\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        expect(shown?.files).toMatchObject([{ path: "deploy.sh", change: "created" }])
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
      }),
      { scripts: FILE_SCRIPTS, files: { "/rb/check.sh": "echo check\n" } },
    ))

  it("stops showing a file the reloaded runbook holds as it is on disk", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        const recording = yield* rb.record
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const { sequence } = yield* rb.session
        yield* rb.save(`${FILES_RUNBOOK}\n\nSaved.`)
        expect((yield* rb.block("deploy")).filesOnDisk).toBeUndefined()
        yield* rb.close
        expect(after(yield* Fiber.join(recording), sequence)).toContain("FilesOnDiskChanged deploy")
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("forgets what it was given at a path no block names, and what it read at one the runbook stops naming", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        yield* rb.write("/rb/other.sh", "echo other\n")
        yield* rb.seen("other.sh")
        yield* rb.write("/rb/other.sh", "echo other v2\n")
        yield* rb.save(FILES_RUNBOOK.replace('path="deploy.sh"', 'path="other.sh"'))
        expect((yield* rb.block("deploy")).filesOnDisk).toBeUndefined()
        yield* rb.write("/rb/deploy.sh", "echo deploy v3\n")
        yield* rb.save(FILES_RUNBOOK)
        expect((yield* rb.block("deploy")).filesOnDisk).toBeUndefined()
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("takes a file the block could not take before and still cannot, giving it the error opening would", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", "x".repeat(1024 * 1024 + 1))
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        expect(shown?.files).toMatchObject([{ _tag: "Unreadable", path: "deploy.sh" }])
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.block("deploy")).filesOnDisk).toBeUndefined()
        const [deploy] = (yield* rb.document).blocks
        expect(deploy?._tag === "Misconfigured" ? deploy.errors[0]?.message : "").toContain(
          "is over",
        )
      }),
      { scripts: FILE_SCRIPTS, files: { "/rb/check.sh": "echo check\n" } },
    ))

  it("takes a file two blocks name for both: the other stops showing it, and starts over", () =>
    withEngine(
      runbookOf(
        '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
        '<Run id="again" command="deploy" path="deploy.sh" outputs={["out"]} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("again")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        expect((yield* rb.block("again")).filesOnDisk).toEqual(shown)
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        const again = yield* rb.task("again")
        expect([again.status, again.filesOnDisk]).toEqual([{ _tag: "Idle" }, undefined])
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("takes the files into the runbook as the session last reloaded it", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.save(
          runbookOf(FILES_RUNBOOK, '<Run id="added" command="check" path="check.sh" />'),
        )
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.document).blocks.map((block) => block.id)).toEqual(
          ["deploy", "check", "added"].map((block) => blockId(block)),
        )
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("reloads keeping each file the session holds at its text, and shows how each differs on disk", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.write("/rb/new.sh", "echo new\n")
        const saved = runbookOf(
          FILES_RUNBOOK,
          '<Run id="new" command="new" path="new.sh" outputs={["out"]} />',
        )
        expect(yield* rb.saveHeld(saved)).toEqual({ _tag: "Reloaded" })
        expect(ranWith(asTask((yield* rb.run("deploy")).block))).toEqual({
          _tag: "Shown",
          value: "echo deploy\n",
        })
        expect((yield* rb.block("deploy")).filesOnDisk?.files).toMatchObject([
          { path: "deploy.sh", change: "modified" },
        ])
        expect(ranWith(asTask((yield* rb.run("new")).block))).toEqual({
          _tag: "Shown",
          value: "echo new\n",
        })
        expect((yield* rb.block("new")).filesOnDisk).toBeUndefined()
      }),
      { scripts: { ...FILE_SCRIPTS, new: printsFile("new.sh") }, files: FILES },
    ))

  it("counts the files a reload reads as read from disk: what was read before them shows no more", () =>
    withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        yield* rb.write("/rb/deploy.sh", "echo deploy v3\n")
        expect(yield* rb.save(`${FILES_RUNBOOK}\n\nSaved.`)).toEqual({ _tag: "Reloaded" })
        expect((yield* rb.block("deploy")).filesOnDisk).toBeUndefined()
        yield* rb.write("/rb/check.sh", "echo check v2\n")
        yield* rb.seen("check.sh")
        yield* rb.write("/rb/check.sh", FILES["/rb/check.sh"])
        expect(yield* rb.save(`${FILES_RUNBOOK}\n\nSaved.`)).toEqual({ _tag: "Unchanged" })
        expect((yield* rb.block("check")).filesOnDisk).toBeUndefined()
      }),
      { scripts: FILE_SCRIPTS, files: FILES },
    ))

  it("shows the files a reload it holds back read", () => {
    const gate = makeGate()
    return withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("check")
        yield* Deferred.await(gate.taken)
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        expect(yield* rb.save(`${FILES_RUNBOOK}\n\nSaved.`)).toMatchObject({ _tag: "Running" })
        expect((yield* rb.block("deploy")).filesOnDisk?.files).toMatchObject([
          { path: "deploy.sh", change: "modified" },
        ])
        yield* Deferred.succeed(gate.open, undefined)
      }),
      { scripts: { ...FILE_SCRIPTS, check: gated(gate) }, files: FILES },
    )
  })

  it("keeps what the watcher read after a reload it held back read, once it takes the reload", () => {
    const gate = makeGate()
    return withEngine(
      FILES_RUNBOOK,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("check")
        yield* Deferred.await(gate.taken)
        expect(yield* rb.save(`${FILES_RUNBOOK}\n\nSaved.`)).toMatchObject({ _tag: "Running" })
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.seen("deploy.sh")
        const { sequence } = yield* rb.session
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.next("DocumentChanged", sequence)
        expect((yield* rb.block("deploy")).filesOnDisk?.files).toMatchObject([
          { path: "deploy.sh", change: "modified" },
        ])
      }),
      { scripts: { ...FILE_SCRIPTS, check: gated(gate) }, files: FILES },
    )
  })
})

describe("the runbook's folder a script's run reads", () => {
  const copied = (rb: Effect.Success<typeof opened>) =>
    Effect.map(rb.run("copy"), ({ block }) => ranWith(asTask(block)))
  const shown = (value: string) => ({ _tag: "Shown", value }) as const

  it("keeps its warnings current: a reload that finds a link added or taken away changes the document's warnings, of the same hash, and leaves trust and runs alone; one that finds them the same says nothing", () => {
    const links: Record<string, string> = {}
    return withEngine(
      `<Copies id="copy" command='cat "$RUNBOOK_SOURCE_FILES/lib.sh"' />`,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* copied(rb)
        const { hash } = yield* rb.document
        const recording = yield* rb.record
        const { sequence } = yield* rb.session
        const warned = Effect.map(rb.document, (document) => ({
          hash: document.hash,
          warnings: document.warnings.map((warning) => [warning.code, warning.message]),
        }))
        links["/rb/link.sh"] = "/rb/lib.sh"
        yield* rb.reload
        const added = yield* warned
        yield* rb.reload
        delete links["/rb/link.sh"]
        yield* rb.reload
        const removed = yield* warned
        expect(added).toEqual({
          hash,
          warnings: [["notCopied", expect.stringContaining("link.sh")]],
        })
        expect(removed).toEqual({ hash, warnings: [] })
        expect((yield* rb.session).trust).toEqual({ trusted: true, hash })
        expect(yield* rb.status("copy")).toEqual(DONE)
        yield* rb.close
        const events = after(yield* Fiber.join(recording), sequence)
        expect(events.filter((event) => event === "DocumentChanged")).toHaveLength(2)
        expect(events).not.toContain("TrustChanged")
        expect(events).not.toContain("BlockStatusChanged copy")
      }),
      { files: { "/rb/lib.sh": "v1\n" }, links },
    )
  })

  it("is the folder as the session read it: an edit on disk reaches no run until a reload reads it, which changes no hash and starts no block over", () =>
    withEngine(
      '<Copies id="copy" command="cat lib.sh" />',
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        expect(yield* copied(rb)).toEqual(shown("v1\n"))
        yield* rb.write("/rb/lib.sh", "v2\n")
        expect(yield* copied(rb)).toEqual(shown("v1\n"))
        const recording = yield* rb.record
        const { sequence } = yield* rb.session
        const { hash } = yield* rb.document
        yield* rb.reload
        expect((yield* rb.document).hash).toEqual(hash)
        expect((yield* rb.session).trust).toEqual({ trusted: true, hash })
        expect(yield* rb.status("copy")).toEqual(DONE)
        expect(yield* copied(rb)).toEqual(shown("v2\n"))
        yield* rb.close
        const events = after(yield* Fiber.join(recording), sequence)
        expect(events).not.toContain("DocumentChanged")
        expect(events).not.toContain("TrustChanged")
      }),
      { files: { "/rb/lib.sh": "v1\n" } },
    ))

  it("is kept as the session read it by a reload that holds the files back, and read again by the next that reads them", () =>
    withEngine(
      '<Copies id="copy" command="cat lib.sh" />',
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.write("/rb/lib.sh", "v2\n")
        yield* rb.saveHeld('<Copies id="copy" command="cat lib.sh" />\n\nSaved.')
        yield* rb.trust
        expect(yield* copied(rb)).toEqual(shown("v1\n"))
        yield* rb.reload
        expect(yield* copied(rb)).toEqual(shown("v2\n"))
      }),
      { files: { "/rb/lib.sh": "v1\n" } },
    ))

  it("is kept as the session read it while a person's View > Reload of a changed runbook waits for a running block: a run started in the wait gets the old copy, and the next after the reload applies the new", () => {
    const gate = makeGate()
    const before = runbookOf(
      '<Run id="kept" command="kept" />',
      '<Copies id="copy" command="cat lib.sh" />',
    )
    return withEngine(
      before,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        yield* rb.write("/rb/lib.sh", "v2\n")
        yield* rb.write(RUNBOOK, `${before}\n\nChanged.`)
        expect(yield* (yield* RunbookReloads).reload(rb.view.session, "read", "reread")).toEqual({
          _tag: "Running",
          blocks: [blockId("kept")],
        })
        const { sequence } = yield* rb.session
        expect(yield* copied(rb)).toEqual(shown("v1\n"))
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.next("DocumentChanged", sequence)
        yield* rb.trust
        expect(yield* copied(rb)).toEqual(shown("v2\n"))
      }),
      { scripts: { kept: gated(gate) }, files: { "/rb/lib.sh": "v1\n" } },
    )
  })

  it("is read again at once by a reload that finds only the folder changed, while a block runs", () => {
    const gate = makeGate()
    return withEngine(
      runbookOf('<Run id="kept" command="kept" />', '<Copies id="copy" command="cat lib.sh" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(gate.taken)
        yield* rb.write("/rb/lib.sh", "v2\n")
        yield* (yield* RunbookReloads).reload(rb.view.session, "read", "reread")
        expect(yield* copied(rb)).toEqual(shown("v2\n"))
        expect(yield* rb.status("kept")).toEqual({ _tag: "Running" })
        yield* Deferred.succeed(gate.open, undefined)
      }),
      { scripts: { kept: gated(gate) }, files: { "/rb/lib.sh": "v1\n" } },
    )
  })

  it("is read again when the person loads a block's changed file, and not when the watcher only sees it change", () =>
    withEngine(
      '<Copies id="copy" path="run.sh" />',
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        expect(yield* copied(rb)).toEqual(shown("v1\n"))
        yield* rb.write("/rb/lib.sh", "v2\n")
        yield* rb.write("/rb/run.sh", "cat lib.sh # v2\n")
        yield* rb.seen("run.sh")
        expect(yield* copied(rb)).toEqual(shown("v1\n"))
        const onDisk = (yield* rb.block("copy")).filesOnDisk
        if (onDisk === undefined) throw new Error("copy shows no files on disk")
        expect(yield* rb.reloadFiles("copy", onDisk.hash)).toEqual({ _tag: "Reloaded" })
        expect(yield* copied(rb)).toEqual(shown("v2\n"))
      }),
      { files: { "/rb/lib.sh": "v1\n", "/rb/run.sh": "cat lib.sh\n" } },
    ))

  it("is read with the home folders the process's environment names, HOME's and USERPROFILE's, never waiting on the live environment, and none for a runbook in either, which warns", async () => {
    const opensWith = (homes: Readonly<Record<string, string>>) =>
      withEngine(
        '<Copies id="copy" command="cat lib.sh" />',
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.reload
          return (yield* rb.session).warnings.map(({ code }) => code)
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(2),
            orElse: () => Effect.succeed(["waited on the live environment"]),
          }),
        ),
        {
          files: { "/rb/lib.sh": "v1\n" },
          processEnvironment: homes,
          liveEnvironment: { now: Effect.never, freshPath: Effect.succeedNone },
        },
      )
    expect(await opensWith({ HOME: "/rb" })).toEqual(["notCopied"])
    expect(await opensWith({ HOME: "/home/someone" })).toEqual([])
    expect(await opensWith({ HOME: "/home/someone", USERPROFILE: "/rb" })).toEqual(["notCopied"])
    expect(await opensWith({ HOME: "/rb", USERPROFILE: "/home/someone" })).toEqual(["notCopied"])
    expect(await opensWith({ USERPROFILE: "/rb" })).toEqual(["notCopied"])
    expect(await opensWith({ HOME: "/home/someone", USERPROFILE: "/home/other" })).toEqual([])
  })

  it("is let go, with its warning, by a reload that holds the files back and takes the last script out", () =>
    withEngine(
      '<Copies id="copy" command="cat lib.sh" />',
      Effect.gen(function* () {
        const rb = yield* opened
        const codes = Effect.map(rb.document, ({ warnings }) => warnings.map(({ code }) => code))
        expect(yield* codes).toEqual(["notCopied"])
        expect(yield* rb.saveHeld("# No scripts now")).toEqual({ _tag: "Reloaded" })
        expect(yield* codes).toEqual([])
      }),
      { processEnvironment: { HOME: "/rb" } },
    ))

  it("is no copy of a home folder once the person loads a block's changed file", () =>
    withEngine(
      '<Copies id="copy" path="run.sh" />',
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.write("/rb/run.sh", "cat lib.sh # v2\n")
        yield* rb.seen("run.sh")
        const onDisk = (yield* rb.block("copy")).filesOnDisk
        if (onDisk === undefined) throw new Error("copy shows no files on disk")
        expect(yield* rb.reloadFiles("copy", onDisk.hash)).toEqual({ _tag: "Reloaded" })
        expect(yield* copied(rb)).toEqual(shown("(no copy)"))
      }),
      {
        files: { "/rb/lib.sh": "v1\n", "/rb/run.sh": "cat lib.sh\n" },
        processEnvironment: { HOME: "/rb" },
      },
    ))

  it("is no copy for a run of a runbook whose folder is over its limits", () =>
    withEngine(
      '<Copies id="copy" command="cat lib.sh" />',
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        expect(yield* copied(rb)).toEqual(shown("(no copy)"))
      }),
      {
        files: {
          "/rb/lib.sh": "v1\n",
          ...Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`/rb/many/f${i}`, "f"])),
        },
      },
    ))

  describe("while an agent's run waits for approval", () => {
    type Opened = Effect.Success<typeof opened>
    const COPY = '<Copies id="copy" command="cat lib.sh" />'
    const LIB = { "/rb/lib.sh": "v1\n" }
    const many = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`/rb/many/f${i}`, "f"]))
    const asks = (rb: Opened, block: string) =>
      Effect.map(
        Effect.provideService(rb.start(block), Caller, { origin: "agent" }),
        (answered) => {
          if (answered._tag !== "AwaitingApproval") throw new Error(JSON.stringify(answered))
          return answered.approval
        },
      )
    const approvals = (events: ReadonlyArray<EventEnvelope>) =>
      events.flatMap(({ event }) =>
        event._tag === "ApprovalResolved" ? [[event.approval, event.approved] as const] : [],
      )

    const approvedAfter = (
      change: (
        rb: Opened,
        links: Record<string, string>,
      ) => Effect.Effect<unknown, unknown, Engine | RunbookReloads | Caller>,
      {
        runbook = COPY,
        block = "copy",
        files = LIB,
      }: {
        readonly runbook?: string
        readonly block?: string
        readonly files?: Readonly<Record<string, string>>
      } = {},
    ) => {
      const links: Record<string, string> = {}
      return withEngine(
        runbook,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened
          yield* rb.trust
          const recording = yield* rb.record
          const approval = yield* asks(rb, block)
          yield* change(rb, links)
          const approved = yield* Effect.result(
            engine.resolveApproval({ session: rb.view.session, approval, approve: true }),
          )
          const { block: view } = yield* rb.wait(block)
          const { trusted } = (yield* rb.session).trust
          yield* rb.close
          const events = yield* Fiber.join(recording)
          return {
            found: approved._tag === "Success",
            resolved: approvals(events).map(([id, was]) => [id === approval, was]),
            ran: events.some(
              ({ event }) =>
                event._tag === "BlockStatusChanged" &&
                event.block === block &&
                (event.status._tag === "Running" || event.status._tag === "Done"),
            ),
            status: statusOf(view),
            trusted,
          }
        }),
        { files, links, scripts: SCRIPTS, settings: { agentAccess: true } },
      )
    }

    const WITHDRAWN = { found: false, resolved: [[true, false]], ran: false, trusted: true }
    const APPROVED = {
      found: true,
      resolved: [[true, true]],
      ran: true,
      status: DONE,
      trusted: true,
    }

    const saved = (by: ReloadBy, change: (rb: Opened) => Effect.Effect<unknown, unknown>) =>
      approvedAfter((rb) =>
        Effect.gen(function* () {
          yield* change(rb)
          expect(yield* (yield* RunbookReloads).reload(rb.view.session, "read", by)).toEqual({
            _tag: "Unchanged",
          })
        }),
      )

    for (const by of ["watcher", "reread"] as const) {
      it(`withdraws it once a reload (${by}) takes a changed helper`, async () => {
        expect(await saved(by, (rb) => rb.write("/rb/lib.sh", "v2\n"))).toMatchObject(WITHDRAWN)
      })
      it(`withdraws it once a reload (${by}) takes an added helper`, async () => {
        expect(await saved(by, (rb) => rb.write("/rb/more.sh", "more\n"))).toMatchObject(WITHDRAWN)
      })
      it(`withdraws it once a reload (${by}) finds a helper removed`, async () => {
        expect(await saved(by, (rb) => rb.remove("/rb/lib.sh"))).toMatchObject(WITHDRAWN)
      })
    }

    it("withdraws it once a reload takes a helper whose execute bit alone changed", async () => {
      expect(
        await withEngine(
          COPY,
          Effect.gen(function* () {
            const engine = yield* Engine
            const files = yield* FileSystem
            const rb = yield* opened
            yield* rb.trust
            const approval = yield* asks(rb, "copy")
            yield* files.rm("/rb/lib.sh")
            yield* files.writeFile("/rb/lib.sh", "v1\n", { mode: 0o755 })
            yield* rb.reload
            return yield* Effect.map(
              Effect.flip(
                engine.resolveApproval({ session: rb.view.session, approval, approve: true }),
              ),
              (error) => error._tag,
            )
          }),
          { files: LIB, settings: { agentAccess: true } },
        ),
      ).toBe("UnknownApproval")
    })

    it("withdraws every block's once the person loads one block's changed script, with a changed helper", async () => {
      const result = await approvedAfter(
        (rb) =>
          Effect.gen(function* () {
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* rb.write("/rb/run.sh", "cat lib.sh # v2\n")
            yield* rb.seen("run.sh")
            const onDisk = (yield* rb.block("file")).filesOnDisk
            if (onDisk === undefined) throw new Error("file shows no files on disk")
            expect(yield* rb.reloadFiles("file", onDisk.hash)).toEqual({ _tag: "Reloaded" })
          }),
        {
          runbook: runbookOf(COPY, '<Copies id="file" path="run.sh" />'),
          files: { ...LIB, "/rb/run.sh": "cat lib.sh\n" },
        },
      )
      expect(result).toMatchObject(WITHDRAWN)
    })

    it("withdraws it when a reload brings the copy into being, or ends it", async () => {
      const comes = await approvedAfter(
        (rb) =>
          Effect.andThen(
            Effect.forEach([0, 1, 2, 3], (i) => rb.remove(`/rb/many/f${i}`)),
            rb.reload,
          ),
        { files: { ...LIB, ...many(2000) } },
      )
      const ends = await approvedAfter(
        (rb) =>
          Effect.andThen(
            Effect.forEach([0, 1, 2, 3], (i) => rb.write(`/rb/many/more${i}`, "f")),
            rb.reload,
          ),
        { files: { ...LIB, ...many(1997) } },
      )
      expect({ comes, ends }).toMatchObject({ comes: WITHDRAWN, ends: WITHDRAWN })
    })

    it("keeps it when a reload finds the same content, or a helper changed that no reload has read", async () => {
      const same = await approvedAfter((rb) =>
        Effect.andThen(rb.write("/rb/lib.sh", "v1\n"), Effect.andThen(rb.reload, rb.reload)),
      )
      const unread = await approvedAfter((rb) => rb.write("/rb/lib.sh", "v2\n"))
      expect({ same, unread }).toEqual({ same: APPROVED, unread: APPROVED })
    })

    it("keeps it when a reload finds a change only in what the copy leaves out", async () => {
      const skipped = await approvedAfter((rb) =>
        Effect.andThen(rb.write("/rb/node_modules/pkg/index.js", "new\n"), rb.reload),
      )
      const finder = await approvedAfter((rb) =>
        Effect.andThen(rb.write("/rb/.DS_Store", "new\n"), rb.reload),
      )
      const linked = await approvedAfter(
        (rb, links) =>
          Effect.gen(function* () {
            links["/rb/link.sh"] = "/rb/lib.sh"
            yield* rb.reload
            expect((yield* rb.document).warnings).toHaveLength(1)
          }),
        { runbook: `<Copies id="copy" command='cat "$RUNBOOK_SOURCE_FILES/lib.sh"' />` },
      )
      expect({ skipped, finder, linked }).toEqual({
        skipped: APPROVED,
        finder: APPROVED,
        linked: APPROVED,
      })
    })

    it("keeps it for a block that runs no script, and for a folder that gets no copy", async () => {
      const change = (rb: Opened) => Effect.andThen(rb.write("/rb/lib.sh", "v2\n"), rb.reload)
      const noScript = await approvedAfter(change, {
        runbook: runbookOf(COPY, '<Run id="kept" command="kept" outputs={["out"]} />'),
        block: "kept",
      })
      const noCopy = await approvedAfter(change, { files: { ...LIB, ...many(2001) } })
      expect({ noScript, noCopy }).toEqual({ noScript: APPROVED, noCopy: APPROVED })
    })

    it("goes by where a reload put each block: a script's goes when a helper changes, and one that runs no script stays", async () => {
      const RUN = '<Run id="kept" command="kept" outputs={["out"]} />'
      const askedAt = (block: string) =>
        withEngine(
          runbookOf(COPY, RUN),
          Effect.gen(function* () {
            const rb = yield* opened
            yield* rb.save(runbookOf(RUN, COPY))
            yield* rb.trust
            const approval = yield* asks(rb, block)
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* rb.reload
            return (yield* rb.task(block)).approval?.approval === approval
          }),
          { files: LIB, scripts: SCRIPTS, settings: { agentAccess: true } },
        )
      expect({ script: await askedAt("copy"), none: await askedAt("kept") }).toEqual({
        script: false,
        none: true,
      })
    })

    it("asks again for the agent's next request, whose run gets the new copy, and leaves a person's runs alone", () =>
      withEngine(
        COPY,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened
          yield* rb.trust
          expect(yield* copied(rb)).toEqual(shown("v1\n"))
          const first = yield* asks(rb, "copy")
          yield* rb.write("/rb/lib.sh", "v2\n")
          yield* rb.reload
          expect((yield* rb.task("copy")).approval).toBeUndefined()
          expect(yield* rb.status("copy")).toEqual(DONE)
          expect(ranWith(yield* rb.task("copy"))).toEqual(shown("v1\n"))
          const second = yield* asks(rb, "copy")
          expect(second).not.toBe(first)
          yield* engine.resolveApproval({
            session: rb.view.session,
            approval: second,
            approve: true,
          })
          expect(ranWith(asTask((yield* rb.wait("copy")).block))).toEqual(shown("v2\n"))
          expect(yield* copied(rb)).toEqual(shown("v2\n"))
        }),
        { files: LIB, settings: { agentAccess: true } },
      ))
  })
})

describe("a reload that starts every block over", () => {
  const everyBlockAt = (version: number, suffix = "", extra = 0) =>
    runbookOf(
      formOf(`form${suffix}`, [`region${version}`]),
      `<Run id="task${suffix}" command="task${version}" outputs={["out"]} />`,
      `<Run id="reader${suffix}" command="reader${version}" inputsId="form${suffix}" dependsOn="task${suffix}" outputs={["out"]} />`,
      `<Note id="note${suffix}" confirmationText="Version ${version}">Read this.</Note>`,
      ["```", `version ${version}`, "```"].join("\n"),
      [
        `<Snippet file="v.txt">`,
        "```",
        `{{ .outputs.task${suffix}.out }}`,
        "```",
        "</Snippet>",
      ].join("\n"),
      ...Array.from(
        { length: extra },
        (_, i) => `<Note id="extra${i}${suffix}">Extra, version ${version}.</Note>`,
      ),
    )
  const IDS = ["form", "task", "reader", "note"]
  const STARTED: Readonly<Record<string, Script>> = {
    task1: says("task ran", "t"),
    reader1: says("reader ran", "r"),
  }

  const viewsOf = (rb: Effect.Success<typeof opened>, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const blocks: Record<string, unknown> = {}
      for (const id of ids) blocks[id] = { ...(yield* rb.block(id)), sequence: undefined }
      return { blocks, summaries: (yield* rb.session).blocks }
    })

  it("shows each block as a fresh open of the runbook shows it", async () => {
    const fresh = await withEngine(
      everyBlockAt(2),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        return yield* viewsOf(rb, IDS)
      }),
    )
    const reloaded = await withEngine(
      everyBlockAt(1),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("form")
        yield* rb.run("task")
        yield* rb.run("reader")
        const before = yield* viewsOf(rb, ["task", "reader"])
        expect(before.blocks).toMatchObject({ task: { status: DONE }, reader: { status: DONE } })
        expect(yield* rb.save(everyBlockAt(2))).toEqual({ _tag: "Reloaded" })
        return yield* viewsOf(rb, IDS)
      }),
      { scripts: STARTED },
    )
    expect(reloaded).toEqual(fresh)
  })

  const SLOW = "slow"
  const everyStoreAt = (version: number, suffix: string, extra = 0) =>
    runbookOf(
      formOf(`form${suffix}`, [`region${version}`]),
      [
        `<Form id="slow${suffix}">`,
        "```yaml",
        "- name: slow",
        "  type: string",
        `  default: "{{ ${SLOW} ${version} }}"`,
        "```",
        "</Form>",
      ].join("\n"),
      `<Run id="task${suffix}" command="task${version}" outputs={["out"]} />`,
      `<Run id="reader${suffix}" command="reader${version}" inputsId="form${suffix}" dependsOn="task${suffix}" outputs={["out"]} description="Reads **{{ .inputs.region${version} }}**" />`,
      `<Note id="note${suffix}" confirmationText="Version ${version}">Read this.</Note>`,
      `<Render id="render${suffix}" file="out${version}.txt">\n\`\`\`\n{{ .outputs.task${suffix}.out }}\n\`\`\`\n</Render>`,
      `<Picker id="picker${suffix}" />`,
      `<Gauge id="gauge${suffix}" value="die" />`,
      `<CloudLogin id="cloud${suffix}" account="111" note="v${version}" region="{{ .inputs.region${version} }}" inputsId="form${suffix}" />`,
      `<Script id="script${suffix}" path="deploy.sh" env={{ OUT: "{{ .outputs.task${suffix}.out }}" }} />`,
      `<Run id="agent${suffix}" command="agent${version}" />`,
      `<Written id="written${suffix}" />`,
      ["```", `version ${version}`, "```"].join("\n"),
      [
        `<Snippet file="v.txt">`,
        "```",
        `{{ .outputs.task${suffix}.out }}`,
        "```",
        "</Snippet>",
      ].join("\n"),
      ...Array.from(
        { length: extra },
        (_, i) => `<Note id="extra${i}${suffix}">Extra, version ${version}.</Note>`,
      ),
    )

  it("holds no more entries in any store of per-block state than the document has blocks, after 100 reloads", () => {
    const over: Record<string, string> = {}
    const most: Record<string, number> = {}
    const scripts: Record<string, Script> = {}
    for (let version = 0; version < 100; version++) {
      scripts[`task${version}`] = says("task ran", "t")
      scripts[`reader${version}`] = says("reader ran", "r")
    }
    return withEngine(
      everyStoreAt(0, "-0", 3),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        let suffix = "-0"
        for (let version = 1; version <= 100; version++) {
          yield* rb.set(`form${suffix}`, { [`region${version - 1}`]: "eu-west-1" })
          yield* rb.run(`form${suffix}`)
          yield* rb.run(`task${suffix}`)
          yield* rb.run(`reader${suffix}`)
          if (version % 10 === 1) {
            yield* rb.run(`written${suffix}`)
            yield* rb.reset(`written${suffix}`)
          }
          // A kept run notes who changed its reads, which a reload that starts it over clears.
          if (version % 10 === 5) yield* rb.run(`written${suffix}`)
          yield* rb.wait(`cloud${suffix}`)
          yield* rb.enter(`script${suffix}`, `task${suffix}`, "out", `typed ${version}`)
          const asked = yield* Effect.provideService(rb.start(`agent${suffix}`), Caller, {
            origin: "agent",
          })
          expect(asked._tag).toBe("AwaitingApproval")
          yield* rb.write("/rb/deploy.sh", `echo ${version}`)
          yield* rb.seen("deploy.sh")
          if (version % 2 === 1) suffix = `-${version}`
          const extra = version % 3 === 0 ? 0 : 3
          expect(yield* rb.saveHeld(everyStoreAt(version, suffix, extra))).toEqual({
            _tag: "Reloaded",
          })
        }
      }).pipe(
        Effect.provideService(SessionWork, {
          ...SessionWork.defaultValue(),
          reloaded: ({ blocks, before, stores }) => {
            for (const [store, size] of Object.entries(before))
              most[store] = Math.max(most[store] ?? 0, size)
            for (const [store, size] of Object.entries(stores))
              if (size > blocks) over[store] = `${size} entries for ${blocks} blocks`
          },
        }),
        Effect.provide(Logger.layer([])),
      ),
      {
        scripts,
        providers: providersOf({ cloud: finds }),
        settings: { agentAccess: true },
        files: { "/rb/deploy.sh": "echo 0" },
        boilerplate: {
          renderPreview: (template) =>
            template.includes(SLOW)
              ? Effect.never
              : Effect.succeed({ text: template, length: template.length }),
        },
      },
    ).then(() => {
      expect(over).toEqual({})
      expect(
        Object.keys(most)
          .filter((store) => most[store] === 0)
          .sort(),
      ).toEqual([
        "records.held",
        "records.keptElsewhere",
        "records.notices",
        "removedSaved",
        "resuming",
        "startingOver",
      ])
    })
  }, 120_000)

  it("holds nothing of the blocks a reload dropped, what the watcher read of their files and their logins among it, after 100 reloads that keep the files the session holds", () => {
    const over: Record<string, string> = {}
    const most: Record<string, number> = {}
    const NOTE = '<Note id="note">Read this.</Note>'
    const withScript = (version: number) =>
      runbookOf(
        NOTE,
        `<Script id="script${version}" path="deploy${version}.sh" />`,
        `<CloudLogin id="east${version}" account="111" />`,
        `<CloudLogin id="west${version}" account="111" />`,
      )
    return withEngine(
      NOTE,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        for (let version = 1; version <= 100; version++) {
          const file = `deploy${version}.sh`
          yield* rb.write(`/rb/${file}`, "echo 0")
          expect(yield* rb.saveHeld(withScript(version))).toEqual({ _tag: "Reloaded" })
          for (const login of [`east${version}`, `west${version}`])
            expect(statusOf((yield* rb.wait(login)).block)).toEqual(DONE)
          yield* rb.write(`/rb/${file}`, `echo ${version}`)
          yield* rb.seen(file)
          expect((yield* rb.block(`script${version}`)).filesOnDisk).toBeDefined()
          expect(yield* rb.saveHeld(NOTE)).toEqual({ _tag: "Reloaded" })
        }
      }).pipe(
        Effect.provideService(SessionWork, {
          ...SessionWork.defaultValue(),
          reloaded: ({ blocks, before, stores }) => {
            for (const [store, size] of Object.entries(before))
              most[store] = Math.max(most[store] ?? 0, size)
            for (const [store, size] of Object.entries(stores))
              if (size > blocks) over[store] = `${size} entries for ${blocks} blocks`
          },
        }),
      ),
      { providers: providersOf({ cloud: finds }) },
    ).then(() => {
      expect(over).toEqual({})
      expect(most).toMatchObject({ disk: 1, "records.onDisk": 1, credentials: 2, savedBlocks: 3 })
    })
  })

  it("deletes what it saved of each block a reload dropped once the database deletes again, however many reloads it failed", () => {
    const database = memorySessionDatabase()
    database.failing.add("deleteEvent")
    const waiting: number[] = []
    const at = (version: number) =>
      runbookOf(formOf(`form-${version}`, ["region"]), `<Run id="task-${version}" command="t" />`)
    return withEngine(
      at(0),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        for (let version = 1; version <= 100; version++) {
          yield* rb.set(`form-${version - 1}`, { region: `r${version}` })
          yield* rb.run(`form-${version - 1}`)
          expect(yield* rb.save(at(version))).toEqual({ _tag: "Reloaded" })
        }
        database.failing.delete("deleteEvent")
        yield* rb.set("form-100", { region: "healed" })
        expect(yield* rb.save(`${at(100)}\n\nHealed.`)).toEqual({ _tag: "Reloaded" })
      }).pipe(
        Effect.provideService(SessionWork, {
          ...SessionWork.defaultValue(),
          reloaded: ({ stores }) => {
            waiting.push(stores["removedSaved"] ?? -1)
          },
        }),
      ),
      { database },
    ).then(() => {
      expect(waiting.slice(0, 100)).toEqual(Array.from({ length: 100 }, (_, i) => 2 * (i + 1)))
      expect(waiting.slice(100)).toEqual([0])
    })
  })

  it("holds no login of a block it dropped that started over while it waited, after 100 reloads", () => {
    const over: Record<string, string> = {}
    const most: Record<string, number> = {}
    const providers = providersOf({ cloud: finds })
    const loginAt = (version: number, suffix: string, account = "111") =>
      runbookOf(
        formOf(`form${suffix}`, ["region", `zone${version}`]),
        `<CloudLogin id="cloud${suffix}" account="${account}" region="{{ .inputs.region }}" inputsId="form${suffix}" />`,
      )
    return withEngine(
      loginAt(0, "-0"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        let suffix = "-0"
        for (let version = 1; version <= 100; version++) {
          yield* rb.set(`form${suffix}`, { region: "eu-west-1" })
          yield* rb.run(`form${suffix}`)
          const signedIn = yield* rb.wait(`cloud${suffix}`)
          expect(statusOf(signedIn.block)).toEqual(DONE)
          expect(yield* rb.save(loginAt(version, suffix, "222"))).toEqual({ _tag: "Reloaded" })
          suffix = `-${version}`
          expect(yield* rb.save(loginAt(version, suffix))).toEqual({ _tag: "Reloaded" })
        }
      }).pipe(
        Effect.provideService(SessionWork, {
          ...SessionWork.defaultValue(),
          reloaded: ({ blocks, before, stores }) => {
            for (const [store, size] of Object.entries(before))
              most[store] = Math.max(most[store] ?? 0, size)
            for (const [store, size] of Object.entries(stores))
              if (size > blocks) over[store] = `${size} entries for ${blocks} blocks`
          },
        }),
      ),
      { providers },
    ).then(() => {
      expect(over).toEqual({})
      expect(most).toMatchObject({ credentials: 1, resuming: 1 })
    })
  })
})

const slowToClose = (gate: Gate): Providers => {
  const calls: ProviderCall[] = []
  const layer = Layer.effect(
    CredentialProviders,
    Effect.gen(function* () {
      const inner = yield* CredentialProviders
      return {
        open: (name: string, config: ProviderConfig) =>
          Effect.tap(inner.open(name, config), () =>
            Effect.addFinalizer(() =>
              Effect.andThen(Deferred.succeed(gate.taken, undefined), Deferred.await(gate.open)),
            ),
          ),
      }
    }),
  ).pipe(Layer.provide(testCredentialProviders({ cloud: finds }, calls)))
  return { calls, opens: [], layer }
}
const FORM =
  '<Form id="form">\n```yaml\n- name: region\n  type: string\n  default: eu-west-1\n```\n</Form>'
const LOGIN =
  '<CloudLogin id="cloud" account="111" region="{{ .inputs.region }}" inputsId="form" />'
const answered = (fiber: Fiber.Fiber<unknown, unknown>) => fiber.pollUnsafe() !== undefined

describe("a wait for a sign-in", () => {
  it("goes on while a form's Submit starts it over, and ends signed in", () => {
    const gate = makeGate()
    return withEngine(
      runbookOf(FORM, LOGIN),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("form")
        expect(statusOf((yield* rb.wait("cloud")).block)).toEqual(DONE)
        yield* rb.set("form", { region: "us-east-1" })
        yield* rb.start("form")
        const waiting = yield* Effect.forkChild(rb.wait("cloud"))
        yield* Deferred.await(gate.taken)
        yield* settle
        expect(answered(waiting)).toBe(false)
        yield* Deferred.succeed(gate.open, undefined)
        const { block, timedOut } = yield* Fiber.join(waiting)
        expect({ status: statusOf(block), timedOut }).toEqual({ status: DONE, timedOut: false })
      }),
      { providers: slowToClose(gate) },
    )
  })

  it("ends blocked when it starts over and waits for another block", () => {
    const gate = makeGate()
    const keys = makeGate()
    let runs = 0
    return withEngine(
      runbookOf(
        '<Run id="keys" command="keys" outputs={["out"]} />',
        '<CloudLogin id="cloud" account="{{ .outputs.keys.out }}" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("keys")
        expect(statusOf((yield* rb.wait("cloud")).block)).toEqual(DONE)
        yield* rb.start("keys")
        yield* Deferred.await(keys.taken)
        const waiting = yield* Effect.forkChild(rb.wait("cloud"))
        yield* Deferred.await(gate.taken)
        yield* settle
        const early = answered(waiting)
        yield* Deferred.succeed(gate.open, undefined)
        const { block, timedOut } = yield* Fiber.join(waiting)
        expect({ early, status: statusOf(block)?._tag, timedOut }).toEqual({
          early: false,
          status: "Blocked",
          timedOut: false,
        })
        yield* Deferred.succeed(keys.open, undefined)
      }),
      {
        providers: slowToClose(gate),
        scripts: {
          keys: (input) => (++runs === 1 ? says("ran", "111")(input) : gated(keys)(input)),
        },
      },
    )
  })

  it("ends when the session closes while it starts over", () => {
    const gate = makeGate()
    return withEngine(
      runbookOf(FORM, LOGIN),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.start("form")
        yield* rb.wait("cloud")
        yield* rb.set("form", { region: "us-east-1" })
        yield* rb.start("form")
        yield* Deferred.await(gate.taken)
        const waiting = yield* Effect.forkChild(rb.wait("cloud"))
        yield* settle
        const closing = yield* Effect.forkChild(rb.close)
        yield* settle
        yield* Deferred.succeed(gate.open, undefined)
        yield* Fiber.join(closing)
        const { timedOut } = yield* Fiber.join(waiting)
        expect(timedOut).toBe(false)
      }),
      { providers: slowToClose(gate) },
    )
  })

  it("goes on while a reload starts it over, and ends signed in", () => {
    const gate = makeGate()
    const at = (region: string) => `<CloudLogin id="cloud" account="111" region="${region}" />`
    return withEngine(
      runbookOf(at("eu-west-1")),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.wait("cloud")
        const reloading = yield* Effect.forkChild(rb.save(runbookOf(at("us-east-1"))))
        yield* Deferred.await(gate.taken)
        const waiting = yield* Effect.forkChild(rb.wait("cloud"))
        yield* settle
        const early = answered(waiting)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Fiber.join(reloading)
        const { block, timedOut } = yield* Fiber.join(waiting)
        expect({ early, status: statusOf(block), timedOut }).toEqual({
          early: false,
          status: DONE,
          timedOut: false,
        })
      }),
      { providers: slowToClose(gate) },
    )
  })

  it("goes on while a reload starts it over whose asker gives up meanwhile, and ends signed in", () => {
    const gate = makeGate()
    const at = (region: string) => `<CloudLogin id="cloud" account="111" region="${region}" />`
    return withEngine(
      runbookOf(at("eu-west-1")),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.wait("cloud")
        const reloading = yield* Effect.forkChild(rb.save(runbookOf(at("us-east-1"))))
        yield* Deferred.await(gate.taken)
        const givenUp = yield* Effect.forkChild(Fiber.interrupt(reloading))
        const waiting = yield* Effect.forkChild(rb.wait("cloud"))
        yield* settle
        const early = answered(waiting)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Fiber.join(givenUp)
        const { block, timedOut } = yield* Fiber.join(waiting)
        expect({ early, status: statusOf(block), timedOut }).toEqual({
          early: false,
          status: DONE,
          timedOut: false,
        })
      }),
      { providers: slowToClose(gate) },
    )
  })

  it("ends blocked when a reload starts it over and leaves it waiting for another block", () => {
    const gate = makeGate()
    const keys = '<Run id="keys" command="keys" outputs={["out"]} />'
    return withEngine(
      runbookOf(keys, '<CloudLogin id="cloud" account="111" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.wait("cloud")
        const reloading = yield* Effect.forkChild(
          rb.save(runbookOf(keys, '<CloudLogin id="cloud" account="{{ .outputs.keys.out }}" />')),
        )
        yield* Deferred.await(gate.taken)
        const waiting = yield* Effect.forkChild(rb.wait("cloud"))
        yield* settle
        const early = answered(waiting)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Fiber.join(reloading)
        const { block, timedOut } = yield* Fiber.join(waiting)
        expect({ early, status: statusOf(block)?._tag, timedOut }).toEqual({
          early: false,
          status: "Blocked",
          timedOut: false,
        })
      }),
      { providers: slowToClose(gate) },
    )
  })
})
