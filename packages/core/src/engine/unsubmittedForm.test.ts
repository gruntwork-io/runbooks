import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  ONLY_MARKS_DONE,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import type { Identity, ProviderConfig } from "../credential/provider.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { eventually } from "../test-utils/eventually.ts"
import { heldRenders } from "../test-utils/heldRenders.ts"
import { reachLoginBlock } from "../test-utils/probeBlocks.ts"
import { onQuickClock } from "../test-utils/quickClock.ts"
import { settle } from "../test-utils/settle.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { statusOf } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller, type EventPage, LIMITS, type RunResult, SubmitName } from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const ran: string[] = []

const valuesOf = (values: TaskInput["values"]): string =>
  Array.from(values, ([name, value]) => `${name}=${templateText(Redacted.value(value))}`).join(" ")

const deploy = defineTask({
  name: "Deploy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ variables: Schema.optionalKey(Schema.Array(ToyField)) }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  ignoredSettings: () => [],
  inheritsFields: true,
  effects: [],
  outputs: () => ({}),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables ?? [])),
  run: (_p, input) => Stream.fromEffectDrain(Effect.sync(() => ran.push(valuesOf(input.values)))),
  instruction: () => [],
})

const holds = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Holds",
  run: (_p, input) => Stream.fromEffectDrain(Effect.sync(() => ran.push(valuesOf(input.values)))),
})

const fails = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Fails",
  run: () => Stream.fail(new TaskFailed({ message: "no" })),
})

let ends: Deferred.Deferred<void>

const lasts = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Lasts",
  run: () => Stream.fromEffectDrain(Effect.suspend(() => Deferred.await(ends))),
})

const stopsSlowly = defineTask({
  ...TOY_REGISTRY.Run,
  name: "StopsSlowly",
  run: () =>
    Stream.fromEffectDrain(
      Effect.onInterrupt(Effect.never, () => Effect.suspend(() => Deferred.await(ends))),
    ),
})

const marks = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Marks",
  scripts: { sources: () => ONLY_MARKS_DONE },
})

const asks = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Asks",
  question: {
    choices: [{ key: "go", label: "Go", does: "It goes." }],
    ask: () =>
      Effect.succeed(
        Option.some({
          subject: "it",
          heading: "Go?",
          message: "It asks.",
          choices: ["go" as const],
        }),
      ),
  },
})

const emits = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Emits",
  run: () => Stream.make({ _tag: "Output" as const, key: "out", value: "x" }),
})

const gives = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Gives",
  run: (_p, input) =>
    Stream.suspend(() => {
      ran.push(valuesOf(input.values))
      return Stream.make({ _tag: "Output" as const, key: "out", value: "x" })
    }),
})

const writer = defineTask({
  name: "Writer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      for (const [name, value] of reads.values)
        yield* Effect.orDie(
          fs.writeFile(`${into}/${name}.txt`, templateText(Redacted.value(value))),
        )
    }),
  run: (_p, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const { rendered } = input
        if (rendered === undefined) return yield* Effect.die("A Writer's run is given its render.")
        for (const at of rendered.files)
          yield* Effect.orDie(
            fs.copyFile(`${rendered.folder}/${at}`, `${input.paths.output}/${at}`),
          )
        return Stream.fromIterable(
          rendered.files.map((at) => ({
            _tag: "File" as const,
            path: `${input.paths.output}/${at}`,
            change: "created" as const,
          })),
        )
      }),
    ),
  instruction: () => [],
})

const WHO: Identity = {
  principal: "ada@example.com",
  kind: "user",
  method: "sso",
  targets: { account: { id: "111", name: "main" } },
}
const provider = (_config: ProviderConfig): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "token"],
  },
  detect: (sources) =>
    Effect.succeed(
      sources.some(({ kind }) => kind === "values")
        ? Option.some({ identity: WHO, source: "saved" })
        : Option.none(),
    ),
  signIn: () => Stream.make({ _tag: "SignedIn" as const, identity: WHO }),
  env: Effect.succeed({
    values: [
      {
        name: "account",
        value: Redacted.make("111"),
        sensitive: false,
        to: ["output"],
        file: false,
      },
    ],
    expiresAt: Option.none(),
  }),
})

const run = <A, E>(
  runbook: ReadonlyArray<string>,
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem | SettingsStore>,
  {
    database = memorySessionDatabase(),
    formValues,
    boilerplate = makeTestBoilerplate(),
    calls = [],
    cloud = provider,
    confirmAgentRuns = false,
  }: {
    database?: ReturnType<typeof memorySessionDatabase>
    formValues?: "live"
    boilerplate?: ReturnType<typeof makeTestBoilerplate>
    calls?: ProviderCall[]
    cloud?: (config: ProviderConfig) => ScriptedProvider
    confirmAgentRuns?: boolean
  } = {},
): Promise<A> =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: {
            ...TOY_REGISTRY,
            Deploy: deploy,
            Holds: holds,
            Writer: writer,
            Fails: fails,
            Lasts: lasts,
            StopsSlowly: stopsSlowly,
            Marks: marks,
            Emits: emits,
            Gives: gives,
            Asks: asks,
            ReachLogin: reachLoginBlock,
          },
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
          ...(formValues === undefined ? {} : { formValues }),
        }),
      ),
      Effect.provide(testCredentialProviders({ cloud }, calls)),
      Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns })),
      Effect.provide(boilerplate),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook.join("\n\n") }, ["/rb"])),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      onQuickClock,
    ),
  )

const asAgent = Effect.provideService(Caller, { origin: "agent" })

const opened = Effect.gen(function* () {
  ran.length = 0
  const engine = yield* Engine
  const reloads = yield* RunbookReloads
  const files = yield* FileSystem
  const found = yield* engine.openSession({ path: RUNBOOK })
  if (found._tag !== "Opened") throw new Error(found.errors.map((e) => e.message).join("\n"))
  const { session, trust } = found.session
  yield* engine.trustSession({ session, hash: trust.hash })
  yield* settle
  const target = (block: string) => ({ session, block: blockId(block) })
  const status = (block: string) => Effect.map(engine.getBlock(target(block)), statusOf)
  const start = (block: string) => Effect.tap(engine.runBlock(target(block)), () => settle)
  const view = (block: string) => engine.getBlock(target(block))
  const held = (block: string) =>
    Effect.map(view(block), (shown) =>
      "waitsForSubmit" in shown ? shown.waitsForSubmit : undefined,
    )
  let seen: EventPage["next"]
  const told = (block: string) =>
    Effect.map(
      engine.readEvents({
        session,
        ...(seen === undefined ? {} : { after: seen }),
        limit: LIMITS.maxEventPage,
        timeoutMillis: 0,
      }),
      (page): ReadonlyArray<string> => {
        seen = page.next ?? seen
        return page.events.flatMap(({ event }) =>
          (event._tag === "BlockStatusChanged" || event._tag === "BlockActionsChanged") &&
          event.block === block
            ? [event._tag]
            : [],
        )
      },
    )
  return {
    view,
    held,
    told,
    engine,
    session,
    target,
    status,
    start,
    set: (block: string, values: Readonly<Record<string, FieldValue>>) =>
      Effect.andThen(engine.setValues({ ...target(block), values }), settle),
    reset: (block: string) => Effect.andThen(engine.resetBlock(target(block)), settle),
    save: (runbook: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        yield* files.writeFile(RUNBOOK, runbook.join("\n\n"))
        const reloaded = yield* reloads.reload(session, "read", "watcher")
        yield* settle
        return reloaded
      }),
  }
})

const tag = (name: string, props: string, fields: ReadonlyArray<object>, inside = "") =>
  `<${name} ${props}>\n\n\`\`\`yaml\n${JSON.stringify(fields)}\n\`\`\`\n\n${inside}</${name}>`
const field = (name: string, value?: string, more = {}) => ({
  name,
  type: "string",
  ...(value === undefined ? {} : { default: value }),
  ...more,
})

const ACCOUNT = tag("Form", 'id="config"', [field("Account", "dev"), field("Note")])
const DEPLOY = '<Deploy id="deploy" inputsId="config" />'

const unsubmitted = (form: string, ...more: ReadonlyArray<string>) => {
  const blockerOf = (id: string) => ({ _tag: "Unsubmitted", block: blockId(id) }) as const
  return { _tag: "Blocked", by: [blockerOf(form), ...more.map(blockerOf)] } as const
}
const waitsForValues = (form: string) =>
  ({
    _tag: "Blocked",
    by: [{ _tag: "WaitingFor", block: blockId(form), capability: "values" }],
  }) as const
const refused = <R extends object>(reason: R) => ({ _tag: "Refused", reason }) as const

describe("a step that reads a form changed and never submitted", () => {
  it("waits, naming the form, and its Run starts nothing; a Submit lets it run with what was typed", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        expect(yield* rb.start("deploy")).toEqual(refused(unsubmitted("config")))
        expect(ran).toEqual([])
        yield* rb.start("config")
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=prod Note="])
      }),
    ))

  it("names each such form it reads, and no other", () =>
    run(
      [
        ACCOUNT,
        tag("Form", 'id="region"', [field("Region", "eu")]),
        tag("Form", 'id="other"', [field("Other", "x")]),
        '<Deploy id="deploy" inputsId={["config", "region"]} />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("other", { Other: "y" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.set("region", { Region: "us" })
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config", "region"))
      }),
    ))

  it("runs with the values the form started with while nobody changed it", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=dev Note="])
      }),
    ))

  it("runs again once the change is undone by hand, and waits again at the next one", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        for (const [Account, Note] of [
          ["prod", ""],
          ["dev", "soon"],
        ] as const) {
          yield* rb.set("config", { Account, Note })
          expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
          yield* rb.set("config", { Account: "dev", Note: "" })
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        }
      }),
    ))

  it("doesn't wait after the form's first Submit, through more typing and an Undo Submit", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("config")
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.reset("config")
        yield* rb.set("config", { Account: "test" })
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=test Note="])
      }),
    ))

  it("waits for a form it reads through another form's default, unless that default was typed over", () =>
    run(
      [
        ACCOUNT,
        tag("Form", 'id="names" inputsId="config"', [field("Bucket", "{{ .Account }}-logs")]),
        '<Deploy id="deploy" inputsId="names" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        yield* rb.set("names", { Bucket: "mine" })
        yield* rb.start("names")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.start("deploy")
        expect(ran).toEqual(["Bucket=mine"])
      }),
    ))

  it("names a form once, though it reads it directly and through another form's default", () =>
    run(
      [
        ACCOUNT,
        tag("Form", 'id="names" inputsId="config"', [field("Bucket", "{{ .Account }}-logs")]),
        '<Deploy id="deploy" inputsId={["config", "names"]} />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
      }),
    ))

  it("follows a default to the form whose value it reads, and no other", () =>
    run(
      [
        tag("Form", 'id="first"', [field("Account", "a"), field("Region", "eu")]),
        tag("Form", 'id="later"', [field("Account", "b")]),
        tag("Form", 'id="names" inputsId={["first", "later"]}', [
          field("Region", "us"),
          field("Bucket", "{{ .Account }}-{{ .Region }}"),
        ]),
        '<Deploy id="deploy" inputsId="names" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("first", { Account: "c", Region: "ap" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.set("later", { Account: "d" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("later"))
      }),
    ))

  it("follows a template somebody typed in another form", () =>
    run(
      [
        ACCOUNT,
        tag("Form", 'id="names" inputsId="config"', [field("Bucket", "logs")]),
        '<Deploy id="deploy" inputsId="names" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("names", { Bucket: "{{ .Account }}-mine" })
        yield* rb.start("names")
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
      }),
    ))

  it("doesn't count a change to a field its condition hides", () =>
    run(
      [
        tag("Form", 'id="config"', [
          field("Account", "dev"),
          field("Detail", "x", { showWhen: { Account: ["prod"] } }),
        ]),
        DEPLOY,
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        yield* rb.set("config", { Detail: "y" })
        yield* rb.set("config", { Account: "dev" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
      }),
    ))

  it("waits for a resumed sign-in's check, not for the Submit, while it reads a rendering value", async () => {
    const database = memorySessionDatabase()
    const runbook = [
      tag("Form", 'id="config"', [
        field("Account", "dev"),
        field("Slow", "{{ .Account | upper }}"),
        field("Note"),
      ]),
      '<CloudLogin id="cloud" detect={false} account="{{ .inputs.Slow }}" inputsId="config" />',
    ]
    await run(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.engine.actOnCredential({
          ...rb.target("cloud"),
          action: { _tag: "SignIn", method: "sso", fields: {} },
        })
        yield* settle
        yield* rb.set("config", { Note: "typed" })
        yield* rb.engine.closeSession({ session: rb.session })
      }),
      { database, boilerplate: heldRenders().layer },
    )
    const renders = heldRenders()
    const calls: ProviderCall[] = []
    await run(
      runbook,
      Effect.gen(function* () {
        yield* renders.hold("dev")
        const rb = yield* opened
        expect(yield* rb.status("cloud")).not.toEqual(unsubmitted("config"))
        yield* renders.release("dev")
        yield* settle
        expect([yield* rb.status("cloud"), calls.map(({ method }) => method)]).toEqual([
          { _tag: "Done", outcome: "success" },
          expect.arrayContaining(["detect"]),
        ])
      }),
      { database, calls, boilerplate: renders.layer },
    )
  })

  it("says only that it waits for values while the form lacks one it requires", () =>
    run(
      [
        tag("Form", 'id="config"', [
          field("Account", "dev"),
          field("Owner", undefined, { required: true }),
        ]),
        DEPLOY,
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(waitsForValues("config"))
      }),
    ))

  it("keeps the result it has, and only its next run is refused", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("deploy")
        const done = { _tag: "Done", outcome: "success" } as const
        expect(yield* rb.status("deploy")).toEqual(done)
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(done)
        expect(yield* rb.start("deploy")).toEqual(refused(unsubmitted("config")))
        expect(ran).toEqual(["Account=dev Note="])
      }),
    ))

  it("waits for a change an agent made too, while the agent's own run keeps its reason", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* asAgent(rb.set("config", { Account: "prod" }))
        yield* asAgent(rb.engine.confirmValues(rb.target("config")))
        expect(yield* rb.start("deploy")).toEqual(refused(unsubmitted("config")))
        expect(yield* asAgent(rb.start("deploy"))).toEqual(refused(waitsForValues("config")))
        expect(ran).toEqual([])
      }),
    ))

  it("gives an agent whose own field is empty that reason, and a person the form's too", () =>
    run(
      [
        ACCOUNT,
        tag("Deploy", 'id="deploy" inputsId="config"', [
          field("Owner", undefined, { required: true }),
        ]),
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        expect(yield* asAgent(rb.start("deploy"))).toEqual(
          refused({ _tag: "NeedsInput", fields: ["Owner"] }),
        )
        expect(yield* rb.start("deploy")).toEqual(refused(unsubmitted("config")))
      }),
    ))

  it("gives an agent whose run waits for a render the reason of the render", () => {
    const renders = heldRenders()
    return run(
      [
        ACCOUNT,
        tag("Form", 'id="region"', [field("Name", "web"), field("Slow", "{{ .Name | upper }}")]),
        '<Deploy id="deploy" inputsId={["config", "region"]} />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("region")
        yield* rb.set("config", { Account: "prod" })
        yield* renders.hold("api")
        yield* rb.set("region", { Name: "api" })
        const running = yield* Effect.forkChild(asAgent(rb.engine.runBlock(rb.target("deploy"))))
        yield* settle
        yield* rb.engine.cancelBlock(rb.target("deploy"))
        expect(yield* Fiber.join(running)).toEqual(refused(waitsForValues("region")))
        yield* renders.release("api")
      }),
      { boilerplate: renders.layer },
    )
  })

  it("holds an agent too for a change further up, through the default of a submitted form", () =>
    run(
      [
        ACCOUNT,
        tag("Form", 'id="names" inputsId="config"', [field("Bucket", "{{ .Account }}-logs")]),
        '<Deploy id="deploy" inputsId="names" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("names")
        yield* rb.set("config", { Account: "prod" })
        expect(yield* asAgent(rb.start("deploy"))).toEqual(refused(unsubmitted("config")))
        expect(yield* rb.start("deploy")).toEqual(refused(unsubmitted("config")))
        expect(ran).toEqual([])
      }),
    ))

  it("doesn't count a default that renders anew as a change", () =>
    run(
      [
        ACCOUNT,
        tag("Form", 'id="names" inputsId="config"', [field("Bucket", "{{ .Account }}-logs")]),
        '<Deploy id="deploy" inputsId="names" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        yield* rb.start("config")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.start("deploy")
        expect(ran).toEqual(["Bucket=prod-logs"])
      }),
    ))

  it("waits for the changes after a Submit that was refused", () =>
    run(
      [tag("Form", 'id="config"', [field("Account", "dev", { required: true })]), DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "" })
        expect(yield* rb.status("deploy")).toEqual(waitsForValues("config"))
        expect(yield* rb.start("config")).toEqual(
          refused({ _tag: "NeedsInput", fields: ["Account"] }),
        )
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
      }),
    ))

  it("waits after a Reload that starts the form over, and in a session that is opened again", async () => {
    const database = memorySessionDatabase()
    const changed = tag("Form", 'id="config"', [field("Account", "dev"), field("Zone", "a")])
    await run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        yield* rb.start("config")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.save([changed, DEPLOY])
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        yield* rb.engine.closeSession({ session: rb.session })
      }),
      { database },
    )
    await run(
      [changed, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        yield* rb.set("config", { Account: "dev" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
      }),
      { database },
    )
  })

  it("takes a new default from a Reload and doesn't wait, where nobody typed in the form or submitted it", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.save([tag("Form", 'id="config"', [field("Account", "test")]), DEPLOY])
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=test"])
      }),
    ))

  it("waits after a Reload that changes a default somebody had submitted, until the form is submitted again", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("config")
        yield* rb.save([tag("Form", 'id="config"', [field("Account", "test")]), DEPLOY])
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        yield* rb.start("config")
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=dev"])
      }),
    ))

  it("holds a sign-in it hasn't made, and leaves one it made as it is", () =>
    run(
      [
        ACCOUNT,
        '<CloudLogin id="cloud" detect={false} account="{{ .inputs.Account }}" inputsId="config" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        const signIn = rb.engine.actOnCredential({
          ...rb.target("cloud"),
          action: { _tag: "SignIn", method: "sso", fields: {} },
        })
        yield* rb.set("config", { Account: "222" })
        expect(yield* rb.status("cloud")).toEqual(unsubmitted("config"))
        expect(yield* signIn).toEqual(refused(unsubmitted("config")))
        yield* rb.set("config", { Account: "dev" })
        yield* signIn
        yield* settle
        const signedIn = yield* rb.status("cloud")
        yield* rb.set("config", { Account: "222" })
        expect(yield* rb.status("cloud")).toEqual(signedIn)
      }),
    ))

  it("neither looks for a login in a resumed session whose form waits, nor holds a saved one", async () => {
    const login = (props: string) =>
      `<CloudLogin id="cloud" ${props} account="{{ .inputs.Account }}" inputsId="config" />`
    for (const signedIn of [false, true]) {
      const database = memorySessionDatabase()
      const runbook = [ACCOUNT, login(signedIn ? "detect={false}" : "")]
      await run(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          if (signedIn) {
            yield* rb.engine.actOnCredential({
              ...rb.target("cloud"),
              action: { _tag: "SignIn", method: "sso", fields: {} },
            })
            yield* settle
          }
          yield* rb.set("config", { Account: "222" })
          yield* rb.engine.closeSession({ session: rb.session })
        }),
        { database },
      )
      const calls: ProviderCall[] = []
      await run(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          const status = yield* rb.status("cloud")
          const looked = calls.some(({ method }) => method === "detect")
          if (signedIn) expect(status).not.toEqual(unsubmitted("config"))
          else expect([status, looked]).toEqual([unsubmitted("config"), false])
        }),
        { database, calls },
      )
    }
  })

  it("keeps the files a block wrote as they are until the Submit", () =>
    run(
      [
        ACCOUNT,
        tag("Form", 'id="other"', [field("Zone", "a")]),
        '<Writer id="write" inputsId={["config", "other"]} />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        const files = yield* FileSystem
        const settings = yield* SettingsStore
        yield* settings.change({ autoAccept: true })
        yield* rb.start("other")
        yield* rb.start("write")
        const at = `/work/${rb.session}/generated/Account.txt`
        const text = files.readFile(at)
        expect(yield* text).toBe("dev")
        yield* rb.set("config", { Account: "prod" })
        yield* rb.set("other", { Zone: "b" })
        expect(yield* text).toBe("dev")
        expect(yield* files.readFile(`/work/${rb.session}/generated/Zone.txt`)).toBe("a")
        yield* rb.start("config")
        yield* eventually(text, (now) => now === "prod")
      }),
    ))
})

const changedIn = (form: string) => ({ _tag: "Unsubmitted", block: blockId(form) }) as const
const lacking = (form: string) =>
  ({ _tag: "WaitingFor", block: blockId(form), capability: "values" }) as const

describe("a step that has run and reads a form changed and never submitted", () => {
  const FORMS = [
    tag("Form", 'id="config"', [field("Account", "dev"), field("Owner", "me", { required: true })]),
    tag("Form", 'id="region"', [field("Region", "eu")]),
  ]
  const step = (name: string) => `<${name} id="deploy" inputsId={["config", "region"]} />`

  for (const [name, tagName, ended] of [
    ["is done", "Deploy", "Done"],
    ["has failed", "Fails", "Failed"],
    ["was cancelled", "Lasts", "Failed"],
  ] as const)
    it(`says what holds it where it ${name}, and tells the window each time that changes`, () =>
      run(
        [...FORMS, step(tagName)],
        Effect.gen(function* () {
          ends = yield* Deferred.make<void>()
          const rb = yield* opened
          yield* rb.start("deploy")
          if (tagName === "Lasts") {
            yield* rb.engine.cancelBlock(rb.target("deploy"))
            yield* settle
          }
          const status = yield* rb.status("deploy")
          expect(status?._tag).toBe(ended)
          expect(yield* rb.held("deploy")).toBeUndefined()
          yield* rb.told("deploy")
          const after = (form: string, values: Readonly<Record<string, string>>) =>
            Effect.gen(function* () {
              yield* rb.set(form, values)
              expect(yield* rb.status("deploy")).toEqual(status)
              const told = yield* rb.told("deploy")
              return [yield* rb.held("deploy"), told]
            })
          const heard = ["BlockActionsChanged"]
          expect(yield* after("config", { Account: "prod" })).toEqual([
            [changedIn("config")],
            heard,
          ])
          expect((yield* rb.view("deploy")).actions).not.toContain("run")
          expect(yield* after("region", { Region: "us" })).toEqual([
            [changedIn("config"), changedIn("region")],
            heard,
          ])
          expect(yield* after("config", { Account: "dev" })).toEqual([[changedIn("region")], heard])
          expect(yield* after("region", { Region: "eu" })).toEqual([undefined, heard])
          expect((yield* rb.view("deploy")).actions).toContain("run")
          expect(yield* after("config", { Owner: "" })).toEqual([[lacking("config")], heard])
          expect(yield* after("config", { Owner: "you" })).toEqual([[changedIn("config")], heard])
          yield* rb.start("config")
          expect([yield* rb.held("deploy"), yield* rb.told("deploy")]).toEqual([undefined, heard])
          expect(yield* rb.status("deploy")).toEqual(status)
        }),
      ))

  for (const autoAccept of [true, false])
    it(`says so for a block that has written its files, with Auto-accept ${autoAccept ? "on" : "off"}`, () =>
      run(
        [ACCOUNT, '<Writer id="deploy" inputsId="config" />'],
        Effect.gen(function* () {
          const rb = yield* opened
          const settings = yield* SettingsStore
          yield* settings.change({ autoAccept })
          yield* rb.start("deploy")
          expect(yield* rb.held("deploy")).toBeUndefined()
          yield* rb.set("config", { Account: "prod" })
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Done", outcome: "success" })
          expect(yield* rb.held("deploy")).toEqual([changedIn("config")])
          yield* rb.start("config")
          expect(yield* rb.held("deploy")).toBeUndefined()
        }),
      ))

  it("says nothing while it runs, and says so when the run ends on a form changed during it", () =>
    run(
      [ACCOUNT, '<Lasts id="deploy" inputsId="config" />'],
      Effect.gen(function* () {
        ends = yield* Deferred.make<void>()
        const rb = yield* opened
        yield* rb.start("deploy")
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Running" })
        expect(yield* rb.held("deploy")).toBeUndefined()
        yield* rb.told("deploy")
        yield* Deferred.succeed(ends, undefined)
        yield* settle
        expect(yield* rb.held("deploy")).toEqual([changedIn("config")])
        expect(yield* rb.told("deploy")).toEqual(["BlockStatusChanged"])
      }),
    ))

  it("leaves a step that is Blocked with its status alone", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        expect(yield* rb.held("deploy")).toBeUndefined()
      }),
    ))

  it("says nothing new on a sign-in that is made", () =>
    run(
      [
        ACCOUNT,
        '<CloudLogin id="cloud" detect={false} account="{{ .inputs.Account }}" inputsId="config" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.engine.actOnCredential({
          ...rb.target("cloud"),
          action: { _tag: "SignIn", method: "sso", fields: {} },
        })
        yield* settle
        expect((yield* rb.status("cloud"))?._tag).toBe("Done")
        yield* rb.told("cloud")
        yield* rb.set("config", { Account: "222" })
        expect([yield* rb.held("cloud"), yield* rb.told("cloud")]).toEqual([undefined, []])
      }),
    ))

  it("says nothing of a sign-in that is gone", () =>
    run(
      [
        ACCOUNT,
        '<CloudLogin id="cloud" detect={false} />',
        '<Holds id="deploy" inputsId="config" envFrom={["cloud"]} />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        const act = (action: Parameters<typeof rb.engine.actOnCredential>[0]["action"]) =>
          Effect.andThen(rb.engine.actOnCredential({ ...rb.target("cloud"), action }), settle)
        yield* act({ _tag: "SignIn", method: "sso", fields: {} })
        yield* rb.start("deploy")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Done", outcome: "success" })
        yield* act({ _tag: "SignOut" })
        expect((yield* rb.view("deploy")).actions).not.toContain("run")
        expect(yield* rb.held("deploy")).toBeUndefined()
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.held("deploy")).toEqual([changedIn("config")])
      }),
    ))

  it("says nothing of an output that is missing", () =>
    run(
      [
        ACCOUNT,
        '<Emits id="source" outputs={["out"]} />',
        '<Render id="deploy" file="a.txt" inputsId="config">\n\n```\n{{ .outputs.source.out }} {{ .inputs.Account }}\n```\n\n</Render>',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("source")
        yield* rb.start("deploy")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Done", outcome: "success" })
        yield* rb.reset("source")
        expect((yield* rb.view("deploy")).actions).not.toContain("run")
        expect(yield* rb.held("deploy")).toBeUndefined()
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.held("deploy")).toEqual([changedIn("config")])
      }),
    ))

  it("says so again in a session that is opened again", async () => {
    const database = memorySessionDatabase()
    await run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("deploy")
        yield* rb.set("config", { Account: "prod" })
        yield* rb.engine.closeSession({ session: rb.session })
      }),
      { database },
    )
    await run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* rb.held("deploy")).toEqual([changedIn("config")])
      }),
      { database },
    )
  })

  it("says nothing for a step that only marks done, which can't run again", () =>
    run(
      [ACCOUNT, '<Marks id="deploy" inputsId="config" />'],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("deploy")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Done", outcome: "success" })
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.held("deploy")).toBeUndefined()
      }),
    ))
})

describe("a form changed back to what it showed", () => {
  const config = (yaml: string) =>
    `<Form id="config">\n\n\`\`\`yaml\n- name: V\n  ${yaml.replaceAll("\n", "\n  ")}\n\`\`\`\n\n</Form>`
  const list = (start: string) => `type: list\ndefault: ${start}`
  const map = (start: string) => `type: map\ndefault: ${start}`
  const WHOLE = list("[80, 443]")
  const SCHEMA = `${map("{web: {port: 80, tls: true}}")}\nschema: {port: int, tls: bool}`
  const TUPLE = `${list('["a", 1, true]')}\nitems: {_tag: Tuple, schema: {"0": string, "1": int, "2": bool}}`
  const NONE = "type: list"

  const CASES: ReadonlyArray<readonly [string, string, FieldValue, "held" | "free"]> = [
    ["a list of whole numbers", WHOLE, [80, "443"], "free"],
    ["a map with a number", map("{min: 1}"), { min: "1" }, "free"],
    ["a map with true", map("{on: true}"), { on: "true" }, "free"],
    ["a list with a decimal", list("[1.5]"), ["1.5"], "free"],
    ["a decimal written another way", list("[1.5]"), ["1.50"], "held"],
    ["1.0, which is read and shown as 1", list("[1.0]"), ["1"], "free"],
    ["1.0 typed where it shows 1", list("[1.0]"), ["1.0"], "held"],
    ["text where the default is that text", list('["443"]'), ["443"], "free"],
    ["an entry changed", WHOLE, [80, "444"], "held"],
    ["one entry more", WHOLE, [80, 443, "8"], "held"],
    ["one entry fewer", WHOLE, [80], "held"],
    ["a list in another order", WHOLE, ["443", 80], "held"],
    ["a map in another order", map("{a: 1, b: 2}"), { b: "2", a: "1" }, "free"],
    ["a map with another key", map("{a: 1}"), { b: "1" }, "held"],
    ["a map with one key more", map("{a: 1}"), { a: "1", b: "2" }, "held"],
    ["a list in a map as the text it shows", map("{p: [1, 2]}"), { p: "[1,2]" }, "free"],
    ["a list in a map with its numbers as text", map("{p: [1, 2]}"), { p: ["1", "2"] }, "held"],
    ["an entry that is a map", SCHEMA, { web: { tls: "true", port: "80" } }, "free"],
    ["a key changed in such an entry", SCHEMA, { web: { port: "81", tls: "true" } }, "held"],
    ["a key left out of such an entry", SCHEMA, { web: { port: "80" } }, "held"],
    ["an empty text as an entry", list('[""]'), [""], "free"],
    ["an empty text added to an empty list", list("[]"), [""], "held"],
    ["a list back to empty", list("[]"), [], "free"],
    ["a list with no default back to empty", NONE, [], "free"],
    ["a tuple", TUPLE, ["a", "1", "true"], "free"],
    ["a tuple with an element changed", TUPLE, ["a", 2, true], "held"],
    ["a sensitive list", `${list("[80]")}\nsensitive: true`, ["80"], "free"],
  ]

  it.each(CASES)("%s", (_, yaml, entered, outcome) =>
    run(
      [config(yaml), DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { V: entered })
        expect(yield* rb.status("deploy")).toEqual(
          outcome === "held" ? unsubmitted("config") : { _tag: "Idle" },
        )
      }),
    ),
  )

  const BACK = [
    ["a list", WHOLE, [80], [80, "443"], "V=[80,443]"],
    ["a map", map("{min: 1}"), { min: "2" }, { min: "1" }, 'V={"min":1}'],
    ["a map with true", map("{on: true}"), { on: "false" }, { on: "true" }, 'V={"on":true}'],
  ] as const

  it.each(BACK)(
    "lets %s run with the values it started with, in a session opened again too",
    async (_, yaml, other, back, given) => {
      const database = memorySessionDatabase()
      const runbook = [config(yaml), DEPLOY]
      await run(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.set("config", { V: other })
          expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
          yield* rb.set("config", { V: back })
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
          expect((yield* rb.view("deploy")).actions).toContain("run")
          yield* rb.engine.closeSession({ session: rb.session })
        }),
        { database },
      )
      await run(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
          yield* rb.start("deploy")
          expect(ran).toEqual([given])
        }),
        { database },
      )
    },
  )

  it("keeps the entries as they were sent through a Reload, as an edit", () =>
    run(
      [config(WHOLE), DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { V: [80, "443"] })
        yield* rb.save([config(list("[22]")), DEPLOY])
        expect(yield* rb.view("config")).toMatchObject({
          fields: [{ value: { _tag: "Shown", value: [80, "443"] } }],
        })
      }),
    ))

  it.each([
    ["the template is put back", "{{ .inputs.X }}", "free"],
    ["what it showed is typed instead", ["80"], "held"],
  ] as const)("a list whose default is a template, typed over: %s", (_, back, outcome) =>
    run(
      [
        tag("Form", 'id="a"', [{ name: "X", type: "list", default: [80] }]),
        tag("Form", 'id="config" inputsId="a"', [
          { name: "V", type: "list", default: "{{ .inputs.X }}" },
        ]),
        DEPLOY,
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { V: ["1"] })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        yield* rb.set("config", { V: back })
        expect(yield* rb.status("deploy")).toEqual(
          outcome === "held" ? unsubmitted("config") : { _tag: "Idle" },
        )
      }),
    ),
  )
})

describe("a step that reads a form with no Submit", () => {
  it("runs with what is typed in a form inside it", () =>
    run(
      [`<Holds id="deploy">\n${tag("Form", 'id="own"', [field("Account", "dev")])}\n</Holds>`],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("own", { Account: "prod" })
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=prod"])
      }),
    ))

  it("keeps what a form inside it held through a Reload of its default", () => {
    const holding = (value: string) => [
      `<Holds id="deploy">\n${tag("Form", 'id="own"', [field("Account", value)])}\n</Holds>`,
    ]
    return run(
      holding("dev"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.save(holding("test"))
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=dev"])
      }),
    )
  })

  it("doesn't wait in instruction mode, and does once the mode is off", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        const settings = yield* SettingsStore
        yield* settings.change({ instructionMode: true })
        yield* settle
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* settings.change({ instructionMode: false })
        yield* settle
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
      }),
    ))

  it("doesn't wait where a runbook's test sets the values", () =>
    run(
      [ACCOUNT, DEPLOY],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=prod Note="])
      }),
      { formValues: "live" },
    ))
})

const when = (of: string, key: string, is: string, inside: string, more = "") =>
  `<When of="${of}" key="${key}" is={["${is}"]} ${more}>\n\n${inside}\n\n</When>`
const TOGGLE = tag("Form", 'id="toggle"', [field("Mode", "on")])
const whileOn = (inside: string) => when("toggle", "Mode", "on", inside)
const HIDDEN_CONFIG = [TOGGLE, whileOn(ACCOUNT), DEPLOY]
const GATE = '<Gives id="gate" outputs={["out"]} />'
const unshown = (inside: string) => when("gate", "out", "x", inside, 'whenUnknown="hide"')
const DONE = { _tag: "Done", outcome: "success" } as const
const IDLE = { _tag: "Idle" } as const

const hideToggled = Effect.fnUntraced(function* (rb: Effect.Success<typeof opened>) {
  yield* rb.start("toggle")
  yield* rb.set("toggle", { Mode: "off" })
})

describe("a form that a condition hides", () => {
  it("holds nothing: the step runs with what the form started with, and waits again once it shows", () =>
    run(
      HIDDEN_CONFIG,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        yield* hideToggled(rb)
        expect(yield* rb.status("deploy")).toEqual(IDLE)
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=dev Note="])
        yield* rb.set("toggle", { Mode: "on" })
        expect(yield* rb.held("deploy")).toEqual([changedIn("config")])
        expect(yield* rb.start("deploy")).toEqual(refused(unsubmitted("config")))
        yield* rb.reset("deploy")
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        expect(JSON.stringify(yield* rb.view("config"))).toContain('"prod"')
      }),
    ))

  it("still gives what was submitted", () =>
    run(
      HIDDEN_CONFIG,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        yield* rb.start("config")
        yield* hideToggled(rb)
        yield* rb.start("deploy")
        expect(ran).toEqual(["Account=prod Note="])
      }),
    ))

  it("leaves an agent refused for a form nobody submitted", () =>
    run(
      HIDDEN_CONFIG,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "prod" })
        yield* hideToggled(rb)
        expect(yield* asAgent(rb.start("deploy"))).toEqual(refused(waitsForValues("config")))
        expect(ran).toEqual([])
      }),
    ))

  for (const [origin, as] of [
    ["a person", <A, E, R>(read: Effect.Effect<A, E, R>) => read],
    ["an agent", asAgent],
  ] as const)
    it(`takes its line off a step that has run, for ${origin}`, () =>
      run(
        HIDDEN_CONFIG,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.start("deploy")
          yield* rb.set("config", { Account: "prod" })
          expect(yield* as(rb.held("deploy"))).toEqual([changedIn("config")])
          yield* rb.told("deploy")
          yield* hideToggled(rb)
          expect(yield* as(rb.held("deploy"))).toBeUndefined()
          expect(yield* rb.told("deploy")).toContain("BlockActionsChanged")
          yield* rb.set("toggle", { Mode: "on" })
          expect(yield* as(rb.held("deploy"))).toEqual([changedIn("config")])
          expect(yield* rb.told("deploy")).toEqual(["BlockActionsChanged"])
        }),
      ))

  it("lets a block that writes its own files write again, and stops it once the form shows", () =>
    run(
      [
        TOGGLE,
        whileOn(ACCOUNT),
        tag("Form", 'id="other"', [field("Zone", "a")]),
        '<Writer id="write" inputsId={["config", "other"]} />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        const files = yield* FileSystem
        const settings = yield* SettingsStore
        yield* settings.change({ autoAccept: true })
        yield* rb.start("other")
        yield* rb.start("write")
        const written = (name: string) =>
          files.readFile(`/work/${rb.session}/generated/${name}.txt`)
        yield* rb.set("config", { Account: "prod" })
        yield* rb.set("other", { Zone: "b" })
        expect(yield* written("Zone")).toBe("a")
        yield* hideToggled(rb)
        yield* eventually(written("Zone"), (now) => now === "b")
        expect(yield* written("Account")).toBe("dev")
        yield* rb.set("toggle", { Mode: "on" })
        yield* rb.set("other", { Zone: "c" })
        expect(yield* written("Zone")).toBe("b")
      }),
    ))

  it("is followed through to a shown form that its default reads", () =>
    run(
      [
        GATE,
        ACCOUNT,
        unshown(tag("Form", 'id="names" inputsId="config"', [field("Bucket", "{{ .Account }}-b")])),
        '<Deploy id="deploy" inputsId="names" />',
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("names", { Bucket: "mine" })
        expect(yield* rb.status("deploy")).toEqual(IDLE)
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(unsubmitted("config"))
        yield* rb.set("config", { Account: "dev" })
        expect(yield* rb.status("deploy")).toEqual(IDLE)
      }),
    ))

  const part = (title: string, inside: string) => `<Part title="${title}">\n\n${inside}\n\n</Part>`
  const inside = (outer: string, inner: string) => [
    GATE,
    when("gate", "out", "x", when("gate", "out", "x", ACCOUNT, inner), outer),
    DEPLOY,
  ]
  const SHOWS = 'whenUnknown="show"'
  const HIDES = 'whenUnknown="hide"'
  for (const [where, runbook, held] of [
    ["is further down the page", [DEPLOY, ACCOUNT], true],
    ["is in another chapter", [part("One", DEPLOY), part("Two", ACCOUNT)], true],
    ["is inside two conditions that hold", inside(SHOWS, SHOWS), true],
    ["has its own condition off inside one that holds", inside(SHOWS, HIDES), false],
    ["has its own condition on inside one that doesn't", inside(HIDES, SHOWS), false],
  ] as const)
    it(`${held ? "still holds" : "holds nothing"} where it ${where}`, () =>
      run(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.set("config", { Account: "prod" })
          expect(yield* rb.status("deploy")).toEqual(held ? unsubmitted("config") : IDLE)
        }),
      ))

  it("comes and goes with the sign-in that shows it, and the window hears of it", () =>
    run(
      [
        '<CloudLogin id="cloud" detect={false} />',
        when("cloud", "account", "nobody", ACCOUNT, 'not={true} whenUnknown="hide"'),
        DEPLOY,
      ],
      Effect.gen(function* () {
        const rb = yield* opened
        const act = (action: "SignIn" | "SignOut") =>
          Effect.andThen(
            rb.engine.actOnCredential({
              ...rb.target("cloud"),
              action:
                action === "SignIn"
                  ? { _tag: action, method: "sso", fields: {} }
                  : { _tag: action },
            }),
            settle,
          )
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.status("deploy")).toEqual(IDLE)
        for (const [action, status] of [
          ["SignIn", unsubmitted("config")],
          ["SignOut", IDLE],
          ["SignIn", unsubmitted("config")],
        ] as const) {
          yield* rb.told("deploy")
          yield* act(action)
          expect(yield* rb.status("deploy")).toEqual(status)
          expect(yield* rb.told("deploy")).toContain("BlockStatusChanged")
        }
      }),
    ))

  it("takes a step that ran, and that a Reload then broke, as not run by a condition", () => {
    const after = '<Run id="after" showWhenBlock={{ id: "check", status: "success" }} />'
    return run(
      ['<Gives id="check" outputs={["out"]} />', after],
      Effect.gen(function* () {
        const rb = yield* opened
        const hidden = Effect.map(rb.view("after"), (shown) => shown.hidden === true)
        yield* rb.start("check")
        expect(yield* hidden).toBe(false)
        yield* rb.save(['<Gives id="check" outputs={5} />', after])
        expect((yield* rb.status("check"))?._tag).toBe("Misconfigured")
        expect(yield* hidden).toBe(true)
      }),
    )
  })

  it("takes a step that ran, and is broken as its session opens again, as not run by a condition", async () => {
    const database = memorySessionDatabase()
    const after = '<Run id="after" showWhenBlock={{ id: "check", status: "success" }} />'
    await run(
      ['<Gives id="check" outputs={["out"]} />', after],
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.start("check")
        yield* rb.engine.closeSession({ session: rb.session })
      }),
      { database },
    )
    await run(
      ['<Gives id="check" outputs={5} />', after],
      Effect.gen(function* () {
        const rb = yield* opened
        expect((yield* rb.status("check"))?._tag).toBe("Misconfigured")
        expect((yield* rb.view("after")).hidden).toBe(true)
      }),
      { database },
    )
  })

  it("doesn't keep a resumed sign-in from looking for its login", async () => {
    const database = memorySessionDatabase()
    const runbook = [
      TOGGLE,
      whileOn(ACCOUNT),
      '<CloudLogin id="cloud" account="{{ .inputs.Account }}" inputsId="config" />',
    ]
    await run(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { Account: "222" })
        yield* hideToggled(rb)
        yield* rb.engine.closeSession({ session: rb.session })
      }),
      { database },
    )
    const calls: ProviderCall[] = []
    await run(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("cloud")).not.toEqual(unsubmitted("config"))
        expect(calls.map(({ method }) => method)).toContain("detect")
      }),
      { database, calls },
    )
  })
})

interface Step {
  readonly does: (rb: Effect.Success<typeof opened>) => Effect.Effect<unknown, unknown, Caller>
  readonly status: unknown
  readonly held?: ReadonlyArray<ReturnType<typeof changedIn>>
}

const set =
  (block: string, values: Readonly<Record<string, string>>) =>
  (rb: Effect.Success<typeof opened>) =>
    rb.set(block, values)
const start = (block: string) => (rb: Effect.Success<typeof opened>) => rb.start(block)
const reset = (block: string) => (rb: Effect.Success<typeof opened>) => rb.reset(block)

const permutations = <A>(of: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  of.length < 2
    ? [of]
    : of.flatMap((first, at) =>
        permutations(of.filter((_, other) => other !== at)).map((rest) => [first, ...rest]),
      )

const READER = '<Gives id="deploy" inputsId="config" outputs={["out"]} />'
const changed = [changedIn("config")]

const CIRCLES: ReadonlyArray<{
  readonly name: string
  readonly blocks: ReadonlyArray<string>
  readonly steps: ReadonlyArray<Step>
  readonly ran: ReadonlyArray<string>
}> = [
  {
    name: "a form that only its reader's output shows",
    blocks: [when("deploy", "out", "x", ACCOUNT, 'whenUnknown="hide"'), READER],
    steps: [
      { does: start("deploy"), status: DONE },
      { does: set("config", { Account: "prod" }), status: DONE, held: changed },
      { does: reset("deploy"), status: IDLE },
      { does: start("deploy"), status: DONE, held: changed },
      { does: reset("deploy"), status: IDLE },
    ],
    ran: ["Account=dev Note=", "Account=dev Note="],
  },
  {
    name: "a form inside a step that shows once the form's reader succeeds",
    blocks: [
      [
        '<Run id="wrap" inputsId="config" showWhenBlock={{ id: "deploy", status: "success" }}>',
        // A step's first form is its own, which never waits for a Submit.
        tag("Form", 'id="own"', [field("Own")]),
        ACCOUNT,
        "</Run>",
      ].join("\n\n"),
      READER,
    ],
    steps: [
      { does: start("deploy"), status: DONE },
      { does: set("config", { Account: "prod" }), status: DONE, held: changed },
      { does: reset("deploy"), status: IDLE },
      { does: start("deploy"), status: DONE, held: changed },
    ],
    ran: ["Account=dev Note=", "Account=dev Note="],
  },
  {
    name: "a form that shows until its reader has run",
    blocks: [when("deploy", "out", "x", ACCOUNT, "not={true}"), READER],
    steps: [
      { does: set("config", { Account: "prod" }), status: unsubmitted("config") },
      { does: set("config", { Account: "dev" }), status: IDLE },
      { does: start("deploy"), status: DONE },
      { does: set("config", { Account: "prod" }), status: DONE },
      { does: start("deploy"), status: DONE },
      { does: reset("deploy"), status: unsubmitted("config") },
    ],
    ran: ["Account=dev Note=", "Account=dev Note="],
  },
  {
    name: "two forms that each show the other",
    blocks: [
      when("g", "G", "on", tag("Form", 'id="f"', [field("F", "a")])),
      when("f", "F", "a", tag("Form", 'id="g"', [field("G", "on")])),
      '<Deploy id="deploy" inputsId={["f", "g"]} />',
    ],
    steps: [
      { does: set("f", { F: "b" }), status: unsubmitted("f") },
      { does: set("g", { G: "off" }), status: unsubmitted("f", "g") },
      { does: start("g"), status: IDLE },
      { does: start("deploy"), status: DONE },
      { does: reset("g"), status: DONE, held: [changedIn("f")] },
      { does: reset("deploy"), status: unsubmitted("f") },
    ],
    ran: ["F=a G=off"],
  },
]

describe("a form whose condition hangs on what holds its reader", () => {
  for (const { name, blocks, steps, ran: expected } of CIRCLES)
    for (const first of ["block", "session"] as const)
      it(`comes out the same in every order of the blocks, read by ${first} first: ${name}`, async () => {
        for (const order of permutations(blocks))
          await run(
            order,
            Effect.gen(function* () {
              const rb = yield* opened
              let after: EventPage["next"]
              let heard: unknown
              for (const { does, status, held } of steps) {
                yield* does(rb)
                const listed = Effect.map(rb.engine.getSession({ session: rb.session }), (all) => {
                  const found = all.blocks.find((each) => each.block === "deploy")
                  return found === undefined || !("status" in found) ? undefined : found.status
                })
                const asked = rb.status("deploy")
                for (const read of first === "block" ? [asked, listed] : [listed, asked])
                  expect<unknown>(yield* read).toEqual(status)
                expect<unknown>(yield* rb.held("deploy")).toEqual(held)
                const page = yield* rb.engine.readEvents({
                  session: rb.session,
                  ...(after === undefined ? {} : { after }),
                  limit: LIMITS.maxEventPage,
                  timeoutMillis: 0,
                })
                after = page.next ?? after
                for (const { event } of page.events)
                  if (event._tag === "BlockStatusChanged" && event.block === "deploy")
                    heard = event.status
                expect(heard).toEqual(status)
              }
              expect(ran).toEqual([...expected])
            }),
          )
      })

  it("opens, is trusted and reads alike where the reader is the step the form's frame waits for", async () => {
    const blocks = [
      [
        '<Run id="deploy" showWhenBlock={{ id: "check", status: "success" }}>',
        tag("Form", 'id="own"', [field("Own")]),
        ACCOUNT,
        "</Run>",
      ].join("\n\n"),
      '<Gives id="check" inputsId="config" outputs={["out"]} />',
      '<Deploy id="last" inputsId="config" />',
    ]
    const hidden = { deploy: IDLE, check: IDLE, last: IDLE }
    const shown = { deploy: IDLE, check: DONE, last: unsubmitted("config") }
    for (const order of permutations(blocks))
      for (const asked of permutations(["deploy", "check", "last"] as const)) {
        const database = memorySessionDatabase()
        await run(
          order,
          Effect.gen(function* () {
            const rb = yield* opened
            yield* rb.set("config", { Account: "prod" })
            yield* rb.engine.closeSession({ session: rb.session })
          }),
          { database },
        )
        await run(
          order,
          Effect.gen(function* () {
            const engine = yield* Engine
            const found = yield* engine.openSession({ path: RUNBOOK })
            if (found._tag !== "Opened") throw new Error("The session didn't open.")
            const { session, trust } = found.session
            const read = Effect.gen(function* () {
              const said: Record<string, unknown> = {}
              for (const block of asked)
                said[block] = statusOf(yield* engine.getBlock({ session, block: blockId(block) }))
              return said
            })
            expect(yield* read).toEqual(hidden)
            yield* engine.trustSession({ session, hash: trust.hash })
            yield* settle
            expect(yield* read).toEqual(hidden)
            yield* engine.runBlock({ session, block: blockId("check") })
            yield* settle
            expect(yield* read).toEqual(shown)
          }),
          { database },
        )
      }
  })

  it("is read the same in a session opened again, before and after trust", async () => {
    for (const [runbook, leave] of [
      [
        HIDDEN_CONFIG,
        (rb: Effect.Success<typeof opened>) =>
          Effect.andThen(rb.set("config", { Account: "prod" }), hideToggled(rb)),
      ],
      [
        [when("deploy", "out", "x", ACCOUNT, 'whenUnknown="hide"'), READER],
        (rb: Effect.Success<typeof opened>) =>
          Effect.andThen(
            rb.start("deploy"),
            Effect.andThen(rb.set("config", { Account: "prod" }), rb.reset("deploy")),
          ),
      ],
    ] as const) {
      const database = memorySessionDatabase()
      await run(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* leave(rb)
          yield* rb.engine.closeSession({ session: rb.session })
        }),
        { database },
      )
      await run(
        runbook,
        Effect.gen(function* () {
          const engine = yield* Engine
          const found = yield* engine.openSession({ path: RUNBOOK })
          if (found._tag !== "Opened") throw new Error("The session didn't open.")
          const { session, trust } = found.session
          const deployed = Effect.map(
            engine.getBlock({ session, block: blockId("deploy") }),
            statusOf,
          )
          expect(yield* deployed).toEqual(IDLE)
          yield* engine.trustSession({ session, hash: trust.hash })
          yield* settle
          expect(yield* deployed).toEqual(IDLE)
        }),
        { database },
      )
    }
  })
})

const reach = {
  gate: undefined as Deferred.Deferred<void> | undefined,
  checked: 0,
  status: "reachable" as "reachable" | "noAccess",
}
const reachable = (config: ProviderConfig): ScriptedProvider => {
  const base = provider(config)
  return {
    ...base,
    info: {
      ...base.info,
      levels: [{ name: "account", label: "Account", chosen: "afterSignIn", reach: true }],
    },
    detect: () => Effect.succeed(Option.some({ identity: WHO, source: "env" })),
    targets: () => Effect.succeed([{ id: "111", name: "main" }]),
    select: () => Effect.succeed(WHO),
    reach: (_level, ids) =>
      Effect.gen(function* () {
        reach.checked += 1
        if (reach.gate !== undefined) yield* Deferred.await(reach.gate)
        return ids.map((id) => ({ id, name: id, status: reach.status }))
      }),
  }
}

const SIGN_IN = '<ReachLogin id="cloud" tenants={[{ role: "billing", id: "t1" }]} />'
const SIGNED_IN = 'envFrom={[{ id: "cloud", tenants: ["billing"] }]}'
const A = tag("Form", 'id="a"', [field("Name", "web"), field("Slow", "{{ .Name | upper }}")])
const B = tag("Form", 'id="b"', [field("Region", "eu")])
const step = (name: string, attributes = "") =>
  `<${name} id="deploy" inputsId={["a", "b"]} ${attributes} />`
/** An agent's run is refused for a form it reads and nobody submitted: it reads `b` through `near`. */
const NEAR = tag("Form", 'id="near" inputsId="b"', [field("Region", "{{ .Base }}")])
const AGENTS = [
  A,
  tag("Form", 'id="b"', [field("Base", "eu")]),
  NEAR,
  SIGN_IN,
  `<Holds id="deploy" inputsId={["a", "near"]} ${SIGNED_IN} />`,
]
const read = (name: string) => `Name=${name} Slow=${name.toUpperCase()} Region=eu`
const SUBMIT = SubmitName.make("00000000-0000-4000-8000-000000000001")

const WAITS = {
  "a sign-in's check": { check: true, render: false, submits: false, approval: false },
  "a render": { check: false, render: true, submits: false, approval: false },
  "a render and then a sign-in's check": {
    check: true,
    render: true,
    submits: false,
    approval: false,
  },
  "a Submit that the Run follows": { check: false, render: true, submits: true, approval: false },
  "a Submit that the Run follows, and then a sign-in's check": {
    check: true,
    render: true,
    submits: true,
    approval: false,
  },
  "an approval's check": { check: true, render: false, submits: false, approval: true },
}
type Wait = (typeof WAITS)[keyof typeof WAITS]
type Rb = Effect.Success<typeof opened>

const forked = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.tap(Effect.forkChild(command), () => settle)
const answered = <E>(running: Fiber.Fiber<RunResult | undefined, E>) =>
  Effect.map(Fiber.join(running), (result): unknown =>
    result?._tag === "Refused" ? result.reason : (result?._tag ?? "Started"),
  )
const checkHeld = Effect.gen(function* () {
  const gate = yield* Deferred.make<void>()
  reach.gate = gate
  return Effect.suspend(() => {
    reach.gate = undefined
    return Effect.andThen(Deferred.succeed(gate, undefined), settle)
  })
})
const signedIn = (rb: Rb) =>
  Effect.andThen(
    rb.engine.actOnCredential({ ...rb.target("cloud"), action: { _tag: "Confirm" } }),
    settle,
  )

const typed = (rb: Rb, wait: Wait, to = "us") =>
  rb.set("b", wait.approval ? { Base: to } : { Region: to })
/** An agent's run needs the values seen. */
const reviewed = (rb: Rb) =>
  Effect.forEach(["a", "near"], (form) => asAgent(rb.engine.confirmValues(rb.target(form))), {
    discard: true,
  })

const waits = (
  wait: Wait,
  body: (
    rb: Rb,
    renders: ReturnType<typeof heldRenders>,
  ) => Effect.Effect<
    unknown,
    unknown,
    Engine | RunbookReloads | Caller | FileSystem | SettingsStore
  >,
  runbook: ReadonlyArray<string> = wait.approval
    ? AGENTS
    : [A, B, ...(wait.check ? [SIGN_IN, step("Holds", SIGNED_IN)] : [step("Holds")])],
) => {
  Object.assign(reach, { gate: undefined, checked: 0, status: "reachable" })
  const renders = heldRenders()
  return run(
    runbook,
    Effect.gen(function* () {
      const rb = yield* opened
      if (wait.check) yield* signedIn(rb)
      yield* body(rb, renders)
    }),
    { boilerplate: renders.layer, cloud: reachable, confirmAgentRuns: wait.approval },
  )
}

/** Sends a Run that waits; `rendered` and `checked` end what it waits for, in that order. */
const pressed = (rb: Rb, renders: ReturnType<typeof heldRenders>, wait: Wait) =>
  Effect.gen(function* () {
    let approval: Extract<RunResult, { _tag: "AwaitingApproval" }> | undefined
    if (!wait.submits) yield* rb.start("a")
    if (wait.approval) {
      yield* rb.start("near")
      yield* reviewed(rb)
      const asked = yield* asAgent(rb.engine.runBlock(rb.target("deploy")))
      if (asked._tag !== "AwaitingApproval") return yield* Effect.die(JSON.stringify(asked))
      approval = asked
    }
    const checked = wait.check ? yield* checkHeld : Effect.void
    if (wait.render) {
      yield* renders.hold("api")
      yield* forked(rb.engine.setValues({ ...rb.target("a"), values: { Name: "api" } }))
    }
    if (wait.submits) yield* forked(rb.engine.runBlock({ ...rb.target("a"), submit: SUBMIT }))
    const request: Effect.Effect<RunResult | undefined, unknown, Caller> =
      approval !== undefined
        ? rb.engine.resolveApproval({
            session: rb.session,
            approval: approval.approval,
            approve: true,
          })
        : rb.engine.runBlock({
            ...rb.target("deploy"),
            ...(wait.submits ? { follows: [{ form: blockId("a"), submit: SUBMIT }] } : {}),
          })
    const running = yield* forked(request)
    const rendered = wait.render ? Effect.andThen(renders.release("api"), settle) : Effect.void
    return { running, rendered, checked, loaded: wait.render ? "api" : "web" }
  })

describe("a run that waits, while a form nobody submitted is typed in", () => {
  for (const [name, wait] of Object.entries(WAITS)) {
    it(`starts with what the form started with, after ${name}`, () =>
      waits(wait, (rb, renders) =>
        Effect.gen(function* () {
          const { running, rendered, checked, loaded } = yield* pressed(rb, renders, wait)
          expect([running.pollUnsafe(), ran]).toEqual([undefined, []])
          yield* typed(rb, wait)
          yield* rendered
          if (wait.check)
            expect([running.pollUnsafe(), ran, (yield* rb.view("deploy")).actions]).toEqual([
              undefined,
              [],
              expect.arrayContaining(["cancel"]),
            ])
          yield* checked
          expect([yield* answered(running), ran]).toEqual(["Started", [read(loaded)]])
        }),
      ))

    it(`is refused for a form submitted before and typed in during ${name}`, () =>
      waits(wait, (rb, renders) =>
        Effect.gen(function* () {
          yield* rb.start("b")
          const { running, rendered, checked } = yield* pressed(rb, renders, wait)
          yield* typed(rb, wait)
          yield* rendered
          yield* checked
          expect([yield* answered(running), ran]).toEqual([{ _tag: "ValueChanged" }, []])
        }),
      ))

    it(`is refused for a form typed in and submitted during ${name}`, () =>
      waits(wait, (rb, renders) =>
        Effect.gen(function* () {
          const { running, rendered, checked } = yield* pressed(rb, renders, wait)
          yield* typed(rb, wait)
          yield* rb.start("b")
          yield* rendered
          yield* checked
          expect([yield* answered(running), ran]).toEqual([{ _tag: "ValueChanged" }, []])
        }),
      ))

    if (!wait.approval)
      it(`is refused at once where the form was changed before the press, with ${name} ahead`, () =>
        waits(wait, (rb, renders) =>
          Effect.gen(function* () {
            yield* typed(rb, wait)
            const before = reach.checked
            const { running, rendered, checked } = yield* pressed(rb, renders, wait)
            expect([running.pollUnsafe()?._tag, reach.checked]).toEqual(["Success", before])
            yield* typed(rb, wait, "eu")
            yield* rendered
            yield* checked
            const holding = [{ _tag: "Unsubmitted", block: blockId("b") }]
            // A form that still renders holds the step as well.
            const by =
              wait.render && !wait.submits ? [...waitsForValues("a").by, ...holding] : holding
            expect([yield* answered(running), ran]).toEqual([{ _tag: "Blocked", by }, []])
          }),
        ))
  }

  it("checks no sign-in once its render ends when its cancel was sent before", () => {
    const wait = WAITS["a render and then a sign-in's check"]
    return waits(
      wait,
      (rb, renders) =>
        Effect.gen(function* () {
          ends = yield* Deferred.make<void>()
          yield* rb.start("long")
          const { running, rendered } = yield* pressed(rb, renders, wait)
          const before = reach.checked
          yield* forked(rb.engine.cancelBlock(rb.target("long")))
          yield* forked(rb.engine.cancelBlock(rb.target("deploy")))
          yield* rendered
          yield* Deferred.succeed(ends, undefined)
          yield* settle
          expect([yield* answered(running), reach.checked, ran]).toEqual([
            waitsForValues("a"),
            before,
            [],
          ])
        }),
      [A, B, SIGN_IN, step("Holds", SIGNED_IN), '<StopsSlowly id="long" />'],
    )
  })

  it("writes accepted template changes behind a Submit", () => {
    const wait = { check: false, render: true, submits: true, approval: false }
    return waits(
      wait,
      (rb, renders) =>
        Effect.gen(function* () {
          const files = yield* FileSystem
          const at = (name: string) => files.readFile(`/work/${rb.session}/generated/${name}.txt`)
          yield* (yield* SettingsStore).change({ autoAccept: false })
          yield* rb.start("config")
          yield* rb.start("a")
          yield* rb.start("write")
          yield* renders.hold("api")
          yield* forked(rb.engine.setValues({ ...rb.target("a"), values: { Name: "api" } }))
          yield* rb.set("config", { Account: "prod" })
          const drawn = yield* eventually(
            Effect.option(rb.engine.getNextFiles(rb.target("write"))),
            (now) => Option.exists(now, ({ total }) => total > 0),
          )
          const next = Option.getOrThrow(drawn)
          yield* forked(rb.engine.runBlock({ ...rb.target("a"), submit: SUBMIT }))
          const accepting = yield* forked(
            rb.engine.acceptNextFiles({
              ...rb.target("write"),
              nextFilesVersion: next.version,
              files: ["Account.txt"],
              follows: [{ form: blockId("a"), submit: SUBMIT }],
            }),
          )
          expect(accepting.pollUnsafe()).toBeUndefined()
          yield* rb.set("b", { Region: "us" })
          yield* renders.release("api")
          expect(yield* answered(accepting)).toBe("Started")
          yield* eventually(at("Account"), (text) => text === "prod")
          expect(yield* at("Region")).toBe("eu")
        }),
      [
        A,
        B,
        ACCOUNT,
        '<When id="cond" of="a" key="Name" is={["web", "api"]}>\n\n<Writer id="write" inputsId={["config", "b"]} />\n\n</When>',
      ],
    )
  })

  for (const [ending, last] of [
    ["is stopped", "Blocked"],
    ["is refused by its sign-in's check", "Blocked"],
    ["has run", "Done"],
  ] as const)
    it(`shows nothing of it until the run ${ending}`, () => {
      const wait = WAITS["a sign-in's check"]
      return waits(wait, (rb, renders) =>
        Effect.gen(function* () {
          yield* rb.start("a")
          yield* rb.start("deploy")
          ran.length = 0
          const { running, checked } = yield* pressed(rb, renders, wait)
          const shown = Effect.gen(function* () {
            const view = yield* rb.view("deploy")
            return [statusOf(view), view.actions, yield* rb.held("deploy")]
          })
          const before = yield* shown
          yield* rb.told("deploy")
          yield* rb.set("b", { Region: "us" })
          expect([yield* shown, yield* rb.told("deploy")]).toEqual([before, []])
          expect(yield* answered(yield* forked(rb.engine.runBlock(rb.target("deploy"))))).toEqual({
            _tag: "AlreadyRunning",
          })
          if (ending === "is stopped") {
            yield* rb.engine.cancelBlock(rb.target("deploy"))
            yield* settle
          }
          if (ending === "is refused by its sign-in's check") reach.status = "noAccess"
          yield* checked
          yield* Fiber.join(running)
          yield* settle
          expect(ran).toEqual(last === "Done" ? [read("web")] : [])
          expect(yield* rb.held("deploy")).toEqual([changedIn("b")])
          expect((yield* rb.view("deploy")).actions).not.toContain("run")
          expect(yield* rb.told("deploy")).not.toEqual([])
        }),
      )
    })

  for (const [ending, stops] of [
    ["is stopped", true],
    ["is refused", false],
  ] as const)
    it(`puts the hold back on a step that hasn't run when its run ${ending}`, () => {
      const wait = WAITS["a render"]
      return waits(wait, (rb, renders) =>
        Effect.gen(function* () {
          const { running, rendered } = yield* pressed(rb, renders, wait)
          yield* rb.set("b", { Region: "us" })
          yield* rb.told("deploy")
          const second = yield* forked(rb.engine.runBlock(rb.target("deploy")))
          expect(second.pollUnsafe()?._tag).toBe("Success")
          if (stops) yield* rb.engine.cancelBlock(rb.target("deploy"))
          else {
            yield* asAgent(rb.set("a", { Name: "other" }))
            yield* rendered
          }
          yield* Fiber.join(running)
          yield* settle
          yield* rendered
          expect([yield* rb.status("deploy"), ran]).toEqual([unsubmitted("b"), []])
          expect(yield* rb.told("deploy")).toContain("BlockStatusChanged")
        }),
      )
    })

  for (const submitted of [false, true])
    it(`${submitted ? "renews" : "keeps"} the version of the next run that the window sends, for a form ${submitted ? "submitted before" : "nobody submitted"}`, () => {
      const wait = WAITS["a sign-in's check"]
      return waits(
        wait,
        (rb) =>
          Effect.gen(function* () {
            yield* rb.start("a")
            if (submitted) yield* rb.start("b")
            const version = Effect.map(
              rb.engine.getSession({ session: rb.session }),
              (view) => view.shown.flatMap(({ nextRun }) => nextRun?.version ?? [])[0],
            )
            const shown = yield* version
            expect(shown).toBeDefined()
            const checked = yield* checkHeld
            const running = yield* forked(
              rb.engine.runBlock({ ...rb.target("deploy"), nextRunVersion: shown! }),
            )
            yield* typed(rb, wait)
            if (submitted) yield* typed(rb, wait, "eu")
            expect((yield* version) === shown).toBe(!submitted)
            yield* checked
            expect(yield* answered(running)).toEqual(
              submitted ? { _tag: "NextRunChanged" } : "Started",
            )
          }),
        [
          A,
          B,
          SIGN_IN,
          step("Script", `command="echo {{ .inputs.Region }} {{ .inputs.Name }}" ${SIGNED_IN}`),
        ],
      )
    })

  it("starts where a form that was hidden at the press shows with a change", () => {
    const wait = WAITS["a sign-in's check"]
    return waits(
      wait,
      (rb, renders) =>
        Effect.gen(function* () {
          yield* rb.start("c")
          yield* rb.set("b", { Region: "us" })
          yield* rb.set("c", { Show: "no" })
          const { running, checked } = yield* pressed(rb, renders, wait)
          yield* rb.set("c", { Show: "yes" })
          yield* checked
          expect([yield* answered(running), ran]).toEqual(["Started", [read("web")]])
        }),
      [
        A,
        tag("Form", 'id="c"', [field("Show", "yes")]),
        `<When id="cond" of="c" key="Show" is={["yes"]}>\n\n${B}\n\n</When>`,
        SIGN_IN,
        step("Holds", SIGNED_IN),
      ],
    )
  })

  const CHAIN = [
    ACCOUNT,
    tag("Form", 'id="names" inputsId="config"', [field("Bucket", "{{ .Account }}-logs")]),
    SIGN_IN,
  ]
  const chained = (
    name: string,
    wait: Wait,
    body: (
      rb: Rb,
      checked: Effect.Effect<void>,
    ) => Effect.Effect<unknown, unknown, Engine | Caller>,
  ) =>
    waits(
      wait,
      (rb) =>
        Effect.gen(function* () {
          yield* rb.start("names")
          yield* asAgent(rb.engine.confirmValues(rb.target("names")))
          yield* body(rb, yield* checkHeld)
        }),
      [...CHAIN, `<${name} id="deploy" inputsId="names" ${SIGNED_IN} />`],
    )

  it("holds nothing against an agent's run for a form further up", () =>
    chained("Holds", WAITS["a sign-in's check"], (rb, checked) =>
      Effect.gen(function* () {
        const running = yield* forked(asAgent(rb.engine.runBlock(rb.target("deploy"))))
        yield* rb.set("config", { Account: "prod" })
        yield* checked
        expect([yield* answered(running), ran]).toEqual(["Started", ["Bucket=dev-logs"]])
      }),
    ))

  it("turns Run off, naming the form changed during the check of an agent's run not yet approved", () =>
    chained("Holds", WAITS["an approval's check"], (rb, checked) =>
      Effect.gen(function* () {
        const running = yield* forked(asAgent(rb.engine.runBlock(rb.target("deploy"))))
        yield* rb.set("config", { Account: "prod" })
        expect(yield* rb.view("deploy")).toMatchObject({
          status: unsubmitted("config"),
          canRun: unsubmitted("config"),
        })
        expect(yield* rb.engine.runBlock(rb.target("deploy"))).toEqual(
          refused(unsubmitted("config")),
        )
        yield* checked
        expect([yield* answered(running), ran]).toEqual([unsubmitted("config"), []])
      }),
    ))

  for (const approve of [true, false])
    it(`keeps the approval to ${approve ? "approve" : "refuse"} through a change made while an approval given is checked`, () =>
      chained("Holds", WAITS["an approval's check"], (rb, checked) =>
        Effect.gen(function* () {
          const asking = yield* forked(asAgent(rb.engine.runBlock(rb.target("deploy"))))
          yield* checked
          const asked = yield* Fiber.join(asking)
          if (asked._tag !== "AwaitingApproval") return yield* Effect.die(JSON.stringify(asked))
          const approval = { session: rb.session, approval: asked.approval }
          const checkedAgain = yield* checkHeld
          const approving = yield* forked(rb.engine.resolveApproval({ ...approval, approve: true }))
          yield* rb.set("config", { Account: "prod" })
          expect(yield* rb.view("deploy")).toMatchObject({ approval: { approval: asked.approval } })
          if (!approve) yield* rb.engine.resolveApproval({ ...approval, approve })
          yield* checkedAgain
          if (approve) yield* Fiber.join(approving)
          else expect((yield* Effect.flip(Fiber.join(approving)))._tag).toBe("UnknownApproval")
          expect(ran).toEqual(approve ? ["Bucket=dev-logs"] : [])
          expect(yield* rb.view("deploy")).not.toHaveProperty("approval")
        }),
      ))

  it("asks no approval that the changed form would refuse", () =>
    chained("Holds", WAITS["an approval's check"], (rb, checked) =>
      Effect.gen(function* () {
        const running = yield* forked(asAgent(rb.engine.runBlock(rb.target("deploy"))))
        yield* rb.set("config", { Account: "prod" })
        yield* checked
        expect(yield* answered(running)).toEqual(unsubmitted("config"))
      }),
    ))

  it("asks no question that the changed form would refuse the answer to", () =>
    chained("Asks", WAITS["a sign-in's check"], (rb, checked) =>
      Effect.gen(function* () {
        const running = yield* forked(rb.engine.runBlock(rb.target("deploy")))
        yield* rb.set("config", { Account: "prod" })
        yield* checked
        expect(yield* answered(running)).toEqual(unsubmitted("config"))
      }),
    ))

  for (const meanwhile of [false, true])
    it(`refuses an approval given after the change${meanwhile ? ", while another run waits" : ", which is withdrawn"}`, () => {
      const wait = WAITS["an approval's check"]
      return waits(wait, (rb) =>
        Effect.gen(function* () {
          yield* rb.start("a")
          yield* rb.start("near")
          yield* reviewed(rb)
          const asked = yield* asAgent(rb.engine.runBlock(rb.target("deploy")))
          if (asked._tag !== "AwaitingApproval") return yield* Effect.die(JSON.stringify(asked))
          const checked = yield* checkHeld
          if (meanwhile) yield* forked(rb.engine.runBlock(rb.target("deploy")))
          yield* typed(rb, wait)
          const approve = rb.engine.resolveApproval({
            session: rb.session,
            approval: asked.approval,
            approve: true,
          })
          if (meanwhile) expect(yield* approve).toEqual(refused(unsubmitted("b")))
          else expect((yield* Effect.flip(approve))._tag).toBe("UnknownApproval")
          yield* checked
        }),
      )
    })
})
