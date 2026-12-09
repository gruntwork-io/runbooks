/**
 * A session taking its runbook as it is on disk now (`DocumentChanged`),
 * through the engine: the reload a session's watcher makes when the person
 * chose a watch mode that reloads (`Engine.reloadRunbook`). The runbook is
 * rewritten in the test file system, as an editor saving it would.
 */
import { describe, expect, it } from "bun:test"
import {
  Clock,
  Deferred,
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
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask, statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { SessionWork } from "./session.ts"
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
/** A second runbook in the folder, for a test to open the text a reload refuses. */
const SLOW_RUNBOOK = "/rb/slow.mdx"
const blockId = Schema.decodeSync(BlockId)
const toPath = Schema.decodeSync(RunbookPath)

type Script = (input: TaskInput) => Stream.Stream<TaskEvent<string>, TaskError>

/** Logs `line` and outputs `out` as `value`. */
const says =
  (line: string, value: string): Script =>
  () =>
    Stream.make({ _tag: "Log", stream: "stdout", line }, { _tag: "Output", key: "out", value })

/** Holds a run open: `taken` completes once the run has started; the run ends when `open` does. */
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

/** The toy registry, with `<Run>` running the script its `command` names (nothing, for none). */
/** When each render of a `Written`'s files started, in milliseconds. */
const renderedAt: number[] = []

const registryWith = (scripts: Readonly<Record<string, Script>>) => ({
  ...TOY_REGISTRY,
  Run: defineTask({
    ...TOY_REGISTRY.Run,
    run: (p, input) => scripts[p.command ?? ""]?.(input) ?? Stream.empty,
  }),
  /** A task whose script is the file `path` names, which its next run shows. Its run does nothing. */
  Script: defineTask({
    name: "Script",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ path: RunbookPath }),
    children: { kind: "none" },
    references: {},
    runbookFiles: (p) => [p.path],
    scripts: (p) => [{ _tag: "File", path: p.path } as const],
    scriptLanguage: () => "bash",
    provides: ["run"],
    effects: ["process"],
    outputs: () => ({}),
    run: () => Stream.empty,
    instruction: () => [],
  }),
  /** A task that renders its output, as Template does: `out.txt`, which its run writes as the engine rendered it. */
  Written: defineTask({
    name: "Written",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    runbookFiles: () => [],
    provides: ["run"],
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

/** A cloud provider that finds a login at once, and the values its `env` gives. */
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

/** Every provider call, and each provider opened and closed, in order, by the block that opened it. */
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

/** Runs `program` against an engine for a folder that holds `runbook` at `/rb/runbook.mdx`. */
const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem>,
  {
    scripts = {},
    providers = providersOf({}),
    database = memorySessionDatabase(),
    files = {},
    settings = {},
    boilerplate = {},
  }: {
    readonly scripts?: Readonly<Record<string, Script>>
    readonly providers?: Providers
    readonly database?: MemorySessionDatabase
    /** More files in the runbook's folder, by absolute path. */
    readonly files?: Readonly<Record<string, string>>
    /** The settings as a person set them: none, so agent access is off, by default. */
    readonly settings?: SettingsChange
    /** What renders in place of the test renderer's own, as `renderPreview`. */
    readonly boilerplate?: Parameters<typeof makeTestBoilerplate>[0]
  } = {},
): Promise<A> =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: registryWith(scripts),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(providers.layer),
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate(boilerplate)),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook, ...files }, ["/rb"])),
      ),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )

/** The commands a test sends to the runbook's session, opened now. */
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
    /** The block's status now. */
    status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
    /** The view of a block the test made a task. */
    task: (block: string) => Effect.map(engine.getBlock(target(block)), asTask),
    /** The view of a block the test made a form. */
    form: (block: string) => Effect.map(engine.getBlock(target(block)), asForm),
    set: (block: string, values: Readonly<Record<string, string>>) =>
      engine.setValues({ ...target(block), values }),
    /** Enters `value` in place of the output `from`'s `key` the task `block`'s env reads. */
    enter: (block: string, from: string, key: string, value: string) =>
      engine.enterOutputs({ ...target(block), outputs: [{ block: blockId(from), key, value }] }),
    session: engine.getSession({ session }),
    document: engine.getDocument({ session }),
    /** Saves `text` at `file`, as an editor would. */
    write: (file: string, text: string) => files.writeFile(file, text),
    /** Saves `text` as the runbook, then reloads the session as its watcher would, reading each file again. */
    save: (text: string) =>
      Effect.andThen(files.writeFile(RUNBOOK, text), engine.reloadRunbook(session, "read")),
    /** As `save`, with each file the session holds kept at the text it holds (`runbook` watch mode). */
    saveHeld: (text: string) =>
      Effect.andThen(files.writeFile(RUNBOOK, text), engine.reloadRunbook(session, "held")),
    reload: engine.reloadRunbook(session, "read"),
    /** Removes `file`, as an editor or a person would. */
    remove: (file: string) => files.rm(file),
    /** The first `tag` event logged after `sequence`, waiting for it. */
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
    /** What the session's watcher does when files the runbook names change on disk. */
    seen: (...paths: ReadonlyArray<string>) =>
      engine.filesChanged(
        session,
        paths.map((path) => toPath(path)),
      ),
    reloadFiles: (block: string, hash: ContentHash) =>
      engine.reloadFiles({ ...target(block), hash }),
    /** Collects the whole event log; join it after `close`. */
    record: Effect.forkChild(Stream.runCollect(engine.events({ session }))),
    close: engine.closeSession({ session }),
  }
})

/** The events after `sequence`, as tags with the block each names, if any. */
const after = (events: ReadonlyArray<EventEnvelope>, sequence: number | undefined) =>
  events
    .filter((envelope) => envelope.sequence > (sequence ?? -1))
    .map(({ event }) => ("block" in event ? `${event._tag} ${event.block}` : event._tag))

/** A toy `<Form>` with its fields as YAML children, each a string. */
const formOf = (id: string, fields: ReadonlyArray<string>) =>
  [
    `<Form id="${id}">`,
    "```yaml",
    ...fields.flatMap((name) => [`- name: ${name}`, "  type: string"]),
    "```",
    "</Form>",
  ].join("\n")

const runbookOf = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

/** A Note's title as its markdown tree: a paragraph of its text. */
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

/** `BEFORE` saved again: a block added first, so every block moves; the form and `changed` changed; `removed` gone. */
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

/** Outputs, as `out`, the region it reads. */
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

        // Another block changed; the form is as it was, so its reader still gets what it holds.
        yield* rb.save(
          runbookOf(
            formOf("form", ["region"]),
            '<Run id="read" command="echo" inputsId="form" outputs={["out"]} />',
            '<Run id="other" command="kept" args={["--now"]} />',
          ),
        )
        yield* rb.set("form", { region: "ap-south-1" })
        expect(yield* readOut).toEqual({ out: { _tag: "Shown", value: "ap-south-1" } })

        // The form changed: it is a form with no Submit yet, so its reader gets it as it now starts.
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
        expect(yield* readOut).toEqual({ out: { _tag: "Shown", value: "eu-north-1" } })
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

  // A resumed session starts a field nobody edited from the runbook's default now; a reload
  // keeps the values the form holds, as watch mode's page says.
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

        // Another block changed; the form is as it was, so the block still reads its latest Submit.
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

        // The form changed: it has had no Submit, so the block reads it as it now starts.
        yield* rb.save(
          runbookOf(changed, login, '<Run id="other" command="kept" args={["--now"]} />'),
        )
        expect(yield* signsIn).toEqual(["Signs in to eu-north-1."])
      }),
      { providers, scripts: SCRIPTS },
    )
  })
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
  /** The folders of the renders the session keeps, in its state folder. */
  const kept = (session: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      return yield* Effect.orElseSucceed(
        fs.readdir(`/state/${session}/renders`),
        () => [] as string[],
      )
    })
  /** The next files `written` shows, once they are rendered. */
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
        // The block stays, so what it asks of the next files is what it was: a reload renders them again.
        expect(yield* rb.save(`${WRITTEN}\n\nA note.`)).toEqual({ _tag: "Reloaded" })
        expect(yield* fs.exists(`/state/${rb.view.session}/renders/${folder}`)).toBe(false)
        const shown = (yield* rb.session).shown.find((one) => one.nextFiles !== undefined)
        // What it showed is cleared: Rendering, or a version that is not the one shown before.
        expect(
          shown?.nextFiles?._tag === "Rendering" ||
            (shown?.nextFiles?._tag === "Rendered" && shown.nextFiles.version !== before.version),
        ).toBe(true)
        const again = yield* rendered(rb)
        expect(again.version).not.toBe(before.version)
        // The renders of one block start at least `viewDataEveryMillis` apart, across the reload too.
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
        // Only `changed` changes: `kept` keeps its place, with no run and nothing it reads.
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
        // `removed` comes after `kept` in the runbook, and is asked about first.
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
        // Only `other` changes: `linked` and the block it reads keep their places and runs.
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
        // As it was: its run, log and outputs, under the same run id.
        expect(yield* rb.block("kept")).toEqual({ ...kept, sequence: expect.any(Number) })
        const changed = yield* rb.task("changed")
        expect([changed.status, changed.log, changed.outputs]).toEqual([
          { _tag: "Idle" },
          undefined,
          {},
        ])
        // It keeps its own run, but waits for `changed` again before it runs.
        const dependent = yield* rb.task("dependent")
        expect([dependent.status, dependent.actions]).toEqual([DONE, ["reset"]])
        expect(yield* rb.status("added")).toEqual({ _tag: "Idle" })
        expect(yield* Effect.flip(rb.block("removed"))).toMatchObject({ _tag: "UnknownBlock" })
        // The form changed: its submit is undone, and it keeps the value of the field it still has.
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
          // Still done, it can't run until `changed` is done again.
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
        // The log goes on from the sequence the session had reached.
        const sequences = events.map((envelope) => envelope.sequence)
        expect(sequences).toEqual(sequences.map((_, i) => i))
      }),
      { scripts: SCRIPTS },
    ))

  it("withdraws the outputs a cancelled rerun kept when a reload starts its block over, and keeps them with a block it keeps", () => {
    const runs = new Map<string, number>()
    /** Says it ran, as `name`, then on each later run runs until it is cancelled. */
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
        // `idle` moves to where `ran` was.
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

  /** A Run, a Publisher and a CloudLogin, each with its cosmetic prop as `text` gives it. */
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
      `<CloudLogin id="cloud" account="${account}" note="${text("note")}" />`,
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

        /**
         * What a cosmetic edit keeps of a block: its status and outputs, a
         * task's log, and a form's or task's fields.
         */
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
        // The form moves down a place, and the place it had is a block with no fields.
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
        // Waiting before the reload, for the block at the place `first` takes.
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
        // The run ends, and `shows` asks to read its view data with what it
        // gave. The read starts once the run's save ends, which waits.
        database.holding.set("putEvent", saving)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Deferred.await(saving.reached)
        expect((yield* rb.status("first"))._tag).toBe("Done")
        // `shows` moves while it waits, and asks for what it asked.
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
        /** The file the view data a toy read gives names. */
        const fileOf = (got: ViewDataView | undefined): unknown =>
          got?._tag === "Read" &&
          typeof got.data === "object" &&
          got.data !== null &&
          "file" in got.data
            ? got.data["file"]
            : undefined
        const until = <A, E>(get: Effect.Effect<A, E>, done: (got: A) => boolean) =>
          Effect.gen(function* () {
            for (let tries = 0; !done(yield* get); tries++) {
              if (tries === 2_000)
                return yield* Effect.die(new Error(`It is ${JSON.stringify(yield* get)}.`))
              yield* Effect.sleep("1 millis")
            }
          })
        yield* until(viewDataAt(2), (got) => got?._tag === "Read")
        yield* rb.start("first")
        yield* Deferred.await(gate.taken)
        // The run ends, and `shows` asks to read its view data with what it
        // gave. The read starts at its place once the run's save ends, which waits.
        database.holding.set("putEvent", saving)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Deferred.await(saving.reached)
        expect((yield* rb.status("first"))._tag).toBe("Done")
        // `still`, its read ended, takes that place, and `shows` moves.
        const reloading = yield* Effect.forkChild(rb.save(runbookOf(first, still, shows)))
        yield* until(viewDataAt(1), (got) => fileOf(got) === "still.txt")
        yield* Deferred.succeed(saving.release, undefined)
        expect(yield* Fiber.join(reloading)).toEqual({ _tag: "Reloaded" })
        yield* until(viewDataAt(2), (got) => got?._tag === "Read")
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
        // The runbook that held the same text from the start gets the same error, in its own file.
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
        // A reload that keeps the files the session holds refuses the same text.
        expect(yield* rb.saveHeld(slow)).toEqual(refused)
        expect(yield* rb.save(BEFORE)).toEqual({ _tag: "Unchanged" })
        expect((yield* rb.session).reloadHeld).toBeUndefined()
      }),
      { scripts: SCRIPTS },
    ))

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
        // Each provider the reload stops is closed before any block's opens, so no two share a state folder.
        expect(providers.opens.slice(opensBefore)).toEqual([
          "close regional",
          "close dropped",
          "open regional",
          "open joined",
        ])
        // The changed block's provider opens again with its new props, and finds its login in the values it had.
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

  it("saves what its blocks hold against the new runbook, and not trust: opening the runbook again resumes the runs, and asks for trust", async () => {
    const database = memorySessionDatabase()
    // `kept` stays first, so the session's place for it is the same in both.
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
        // Trusted while the session is open.
        expect((yield* rb.session).trust.trusted).toBe(true)
        yield* rb.close
      }),
      { scripts: SCRIPTS, database },
    )
    // What was saved of a block the runbook no longer has goes with it.
    expect(database.events().filter(({ block }) => block === "removed")).toEqual([])
    await withEngine(
      saved,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(rb.view.trust.trusted).toBe(false)
        // The trust prompt says why it asks again; the run kept is not a block that changed.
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
    // It saved nothing else: the entered row is the one a reload must drop.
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
        // An update that changes nothing of the removed block.
        yield* rb.run("kept")
        // Before the close, which saves again whatever came before.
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
        // Back while the drop of what it saved before still waits.
        yield* rb.save(both)
        database.failing.delete("deleteEvent")
        // The first update drops what `back` saved, and the second saves what it holds now.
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
        // The watcher's reload: a trust the person did not choose for this text is not saved.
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
        // The run ends, and its save against the old runbook waits.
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
    // A run saved against another runbook text is not resumed.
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

/** Outputs the text of `path` as the session gave it to the run. */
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

/** Outputs the bytes of `path` as the session gave them to the run, in hex, and its permission bits in octal. */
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

/** What the block's latest run was given of the file it names. */
const ranWith = (view: BlockView) => asTask(view).outputs["out"]

describe("a block's files on disk", () => {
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
        // Not reloaded yet: the run gets what the session holds.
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
        // An edit the person never reads: the watcher takes it.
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
        // Saved again before the person chose to take it, and not read since.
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
        // Read again with nothing changed: the block shows what it showed.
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
        // The runbook is saved: the watcher reloads it, reading each file again.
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
        // Saved naming other.sh in place of deploy.sh, each read as it is now.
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
        // A file the session held none of is read with the runbook.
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
        // Saved after the reload read it, and read by the watcher.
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

describe("a reload that starts every block over", () => {
  /**
   * A runbook whose every block's props hold `version`, so a reload from one
   * version to another starts each block over: a form, a task that gives
   * outputs, a task that reads both and waits for the first, a display
   * block, and a snippet with no id. `suffix` follows each id, and `extra`
   * notes follow the rest.
   */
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

  /** Each block's view, and the session's summary of each, as a client reads them: the sequence aside. */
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

  /**
   * A block of each kind a session holds state for, at `version`, with
   * `suffix` on each id: a form, and one whose field's default renders
   * until the next reload (`SLOW`), tasks that publish outputs and read one
   * another, a note, a preview, a folder picker, a login that reads the
   * form, a task whose script is a file and whose env reads an output, and
   * one an agent runs; then a fence, a snippet, and `extra` notes.
   */
  /** What a template that renders until the next reload calls. */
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
      // Its read of its view data fails, which the session logs once.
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
    /** Each store that held more entries than blocks after a reload, with what it held after its last. */
    const over: Record<string, string> = {}
    /** The most each store held as a reload started. */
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
          // Once it has run, it renders the next files an Update would write: each render of a
          // block waits for the one before it, so the run is not repeated at every reload.
          // Reset, it keeps what it wrote (`wrote`), which a reload that starts it over clears.
          if (version % 10 === 1) {
            yield* rb.run(`written${suffix}`)
            yield* rb.reset(`written${suffix}`)
          }
          // Run and kept, it notes who changes what it reads (`readsChanged`), which a reload that
          // starts it over clears.
          if (version % 10 === 5) yield* rb.run(`written${suffix}`)
          yield* rb.wait(`cloud${suffix}`)
          // A value entered in place of an output its env reads, which a reload keeps with the block.
          yield* rb.enter(`script${suffix}`, `task${suffix}`, "out", `typed ${version}`)
          // An agent's run waits for the person's approval as the runbook reloads.
          const asked = yield* Effect.provideService(rb.start(`agent${suffix}`), Caller, {
            origin: "agent",
          })
          expect(asked._tag).toBe("AwaitingApproval")
          // The script changed on disk, and the session holds the text it read.
          yield* rb.write("/rb/deploy.sh", `echo ${version}`)
          yield* rb.seen("deploy.sh")
          // Every other reload keeps the ids, so each block starts over; the rest drop every block for new ones.
          if (version % 2 === 1) suffix = `-${version}`
          // Every third drops the places of the blocks at the end too.
          const extra = version % 3 === 0 ? 0 : 3
          expect(yield* rb.saveHeld(everyStoreAt(version, suffix, extra))).toEqual({
            _tag: "Reloaded",
          })
        }
      }).pipe(
        Effect.provideService(SessionWork, {
          decided: () => {},
          read: () => {},
          reloaded: ({ blocks, before, stores }) => {
            for (const [store, size] of Object.entries(before))
              most[store] = Math.max(most[store] ?? 0, size)
            for (const [store, size] of Object.entries(stores))
              if (size > blocks) over[store] = `${size} entries for ${blocks} blocks`
          },
        }),
        // The gauge's failed reads, which are what the test means them to be.
        Effect.provide(Logger.layer([])),
      ),
      {
        scripts,
        providers: providersOf({ cloud: finds }),
        settings: { agentAccess: true },
        files: { "/rb/deploy.sh": "echo 0" },
        // A slow default renders until the reload stops it, within a render's time.
        boilerplate: {
          renderPreview: (template) =>
            template.includes(SLOW)
              ? Effect.never
              : Effect.succeed({ text: template, length: template.length }),
        },
      },
    ).then(() => {
      expect(over).toEqual({})
      // Each store held something for a reload to clear, but four. Only a
      // resumed session's check, or a run whose PATH wasn't read again,
      // fills `notices`; the next test fills
      // `resuming`; a block is `startingOver` only while its start-over
      // runs, apart from any step; and each save empties `removedSaved`
      // while the database deletes, in the reload's own step.
      expect(
        Object.keys(most)
          .filter((store) => most[store] === 0)
          .sort(),
      ).toEqual(["records.notices", "removedSaved", "resuming", "startingOver"])
    })
  })

  it("holds nothing of the blocks a reload dropped, what the watcher read of their files and their logins among it, after 100 reloads that keep the files the session holds", () => {
    const over: Record<string, string> = {}
    const most: Record<string, number> = {}
    const NOTE = '<Note id="note">Read this.</Note>'
    /** The note, a task whose script is a file of its own, and two logins: more blocks than the note alone. */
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
          // The script changes on disk: the block shows how, from what the watcher read.
          yield* rb.write(`/rb/${file}`, `echo ${version}`)
          yield* rb.seen(file)
          expect((yield* rb.block(`script${version}`)).filesOnDisk).toBeDefined()
          // They go, and nothing else names the script's file.
          expect(yield* rb.saveHeld(NOTE)).toEqual({ _tag: "Reloaded" })
        }
      }).pipe(
        Effect.provideService(SessionWork, {
          decided: () => {},
          read: () => {},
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
      // What it held of them as they went: more than the note's one place.
      expect(most).toMatchObject({ disk: 1, "records.onDisk": 1, credentials: 2, savedBlocks: 3 })
    })
  })

  it("deletes what it saved of each block a reload dropped once the database deletes again, however many reloads it failed", () => {
    const database = memorySessionDatabase()
    database.failing.add("deleteEvent")
    /** Whose saved states wait to be deleted, after each reload. */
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
          // Both blocks go, for blocks of other ids.
          expect(yield* rb.save(at(version))).toEqual({ _tag: "Reloaded" })
        }
        database.failing.delete("deleteEvent")
        // One save, once the database deletes again; then a reload that drops nothing reads what waits.
        yield* rb.set("form-100", { region: "healed" })
        expect(yield* rb.save(`${at(100)}\n\nHealed.`)).toEqual({ _tag: "Reloaded" })
      }).pipe(
        Effect.provideService(SessionWork, {
          decided: () => {},
          read: () => {},
          reloaded: ({ stores }) => {
            waiting.push(stores["removedSaved"] ?? -1)
          },
        }),
      ),
      { database },
    ).then(() => {
      // Each reload adds the two blocks it dropped, and no save deletes them.
      expect(waiting.slice(0, 100)).toEqual(Array.from({ length: 100 }, (_, i) => 2 * (i + 1)))
      expect(waiting.slice(100)).toEqual([0])
    })
  })

  it("holds no login of a block it dropped that started over while it waited, after 100 reloads", () => {
    const over: Record<string, string> = {}
    const most: Record<string, number> = {}
    const providers = providersOf({ cloud: finds })
    /** A form whose fields hold `version`, and a login to `account` that reads it. */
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
          // Both start over: the login keeps its sign-in for when it detects
          // again, and waits for the form, which no one submits.
          expect(yield* rb.save(loginAt(version, suffix, "222"))).toEqual({ _tag: "Reloaded" })
          // Then both go, for blocks of other ids.
          suffix = `-${version}`
          expect(yield* rb.save(loginAt(version, suffix))).toEqual({ _tag: "Reloaded" })
        }
      }).pipe(
        Effect.provideService(SessionWork, {
          decided: () => {},
          read: () => {},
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
      // The logins it bounds were there for the reloads to drop.
      expect(most).toMatchObject({ credentials: 1, resuming: 1 })
    })
  })
})
