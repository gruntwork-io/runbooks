import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask, type TaskEvent } from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import type {
  CredentialEnv,
  Identity,
  ProviderConfig,
  ProviderInfo,
} from "../credential/provider.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem, testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller, type SessionId } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const probed = new Map<string, Readonly<Record<string, string>>>()

const shell = defineTask({
  name: "Shell",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ command: Schema.optionalKey(Schema.String) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  scripts: (p: { readonly command?: string }) =>
    p.command === undefined ? [] : [{ _tag: "Prop", prop: "command" } as const],
  scriptLanguage: () => "bash" as const,
  provides: ["run", "env"],
  effects: ["process"],
  outputs: () => ({}),
  run: (p, input) =>
    Stream.suspend(() => {
      probed.set(
        p.command ?? "",
        Object.fromEntries(
          Object.entries(input.env).map(([variable, value]) => [variable, Redacted.value(value)]),
        ),
      )
      return Stream.empty
    }),
  instruction: () => [],
})

const mint = defineTask({
  name: "Mint",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ keys: Schema.Array(Schema.String) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run", "env"],
  effects: [],
  outputs: (p) => Object.fromEntries(p.keys.map((key) => [key, { sensitive: false }])),
  run: (p, input) =>
    Stream.fromIterable(
      p.keys.flatMap((key): ReadonlyArray<TaskEvent<string>> => {
        const value = input.values.get(key)
        return value === undefined
          ? [{ _tag: "Output", key, value: key }]
          : [{ _tag: "Output", key, value: templateText(Redacted.value(value)) }]
      }),
    ),
  instruction: () => [],
})

const REGISTRY = { ...TOY_REGISTRY, Shell: shell, Mint: mint }

const form = (open: string, fields: ReadonlyArray<string>) =>
  [open, "```yaml", ...fields, "```", "</Form>"].join("\n")

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller>,
): Promise<A> =>
  Effect.runPromise(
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
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({})),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )

const commandsFor = (engine: Engine["Service"], session: SessionId) => {
  const target = (block: string) => ({ session, block: blockId(block) })
  const view = engine.getSession({ session })
  return {
    nextRun: Effect.map(view, (shown) => {
      const [only, ...others] = shown.shown.flatMap((one) =>
        one.nextRun === undefined ? [] : [one.nextRun],
      )
      if (only === undefined || others.length > 0) throw new Error("not one next run")
      return only
    }),
    title: (block: string) =>
      Effect.map(view, (shown) => shown.blocks.find((one) => one.block === blockId(block))?.title),
    set: (block: string, values: Readonly<Record<string, FieldValue>>) =>
      engine.setValues({ ...target(block), values }),
    run: (block: string) =>
      Effect.andThen(
        engine.runBlock(target(block)),
        engine.waitForBlock({ ...target(block), timeoutMillis: 5_000 }),
      ),
    start: (block: string) => engine.runBlock(target(block)),
    reset: (block: string) => engine.resetBlock(target(block)),
    enter: (
      block: string,
      outputs: ReadonlyArray<readonly [from: string, key: string, value: string | null]>,
    ) =>
      engine.enterOutputs({
        ...target(block),
        outputs: outputs.map(([from, key, value]) => ({ block: blockId(from), key, value })),
      }),
    status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
  }
}

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  yield* engine.trustSession({ session, hash: trust.hash })
  return commandsFor(engine, session)
})

const waitingFor = (block: string, capability: "run" | "env" = "run") =>
  ({
    _tag: "Blocked",
    by: [{ _tag: "WaitingFor", block: blockId(block), capability }],
  }) as const

const previewOf = (
  next: {
    readonly env: ReadonlyArray<{ readonly name: string; readonly parts: ReadonlyArray<any> }>
  },
  name: string,
) =>
  next.env
    .find((variable) => variable.name === name)
    ?.parts.map((part) => (part._tag === "Text" ? part.text : `<${part.state._tag}>`))
    .join("")

const runbookOf = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

const COND = "{{ if .outputs.one.k }}t{{ else }}e{{ end }}"

describe("a condition on a block that was reset", () => {
  const runbook = [
    '<Mint id="one" keys={["k"]} />',
    `<Shell id="d" command="dep" title=${JSON.stringify(COND)} env={{ A: ${JSON.stringify(COND)} }} />`,
  ].join("\n\n")

  it("blocks its reader, shows its env as waiting and refuses its run, then reads the arm again once the producer is done", async () => {
    probed.clear()
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("one")
        expect((yield* rb.status("d"))?._tag).toBe("Idle")
        expect(previewOf(yield* rb.nextRun, "A")).toBe("t")
        yield* rb.reset("one")
        expect(yield* rb.status("d")).toEqual(waitingFor("one"))
        expect(previewOf(yield* rb.nextRun, "A")).toBe("<Waiting>")
        const refused = yield* rb.start("d")
        expect(refused).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [waitingFor("one").by[0]] },
        })
        expect(probed.has("dep")).toBe(false)
        yield* rb.run("one")
        expect(previewOf(yield* rb.nextRun, "A")).toBe("t")
        yield* rb.run("d")
        expect(probed.get("dep")).toMatchObject({ A: "t" })
      }),
    )
  })
})

describe("a condition on the output of a block that was not run", () => {
  const runbook = [
    '<Mint id="one" keys={["k"]} />',
    `<Shell id="d" command="entered" env={{ A: ${JSON.stringify(COND)} }} />`,
  ].join("\n\n")

  it("waits with no output entered, reads the arm of the value entered in its place, and waits again once that is cleared", async () => {
    probed.clear()
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("d")).toEqual(waitingFor("one"))
        expect(previewOf(yield* rb.nextRun, "A")).toBe("<Waiting>")
        yield* rb.enter("d", [["one", "k", "typed"]])
        expect((yield* rb.status("d"))?._tag).toBe("Idle")
        yield* rb.enter("d", [["one", "k", null]])
        expect(yield* rb.status("d")).toEqual(waitingFor("one"))
        expect(previewOf(yield* rb.nextRun, "A")).toBe("<Waiting>")
        yield* rb.enter("d", [["one", "k", "typed"]])
        yield* rb.run("d")
        expect(probed.get("entered")).toMatchObject({ A: "t" })
      }),
    )
  })
})

describe("a condition on a field that is not done", () => {
  const FIELD = [
    '<Mint id="one" keys={["k"]} />',
    form('<Form id="cfg">', [
      "- name: name",
      "  type: string",
      '  default: "{{ .outputs.one.k }}"',
    ]),
  ]
  const COND_FIELD = "{{ if .inputs.name }}t{{ else }}e{{ end }}"

  it("takes else in a title until the field has its value, then the arm of its value", async () => {
    probed.clear()
    await withEngine(
      [
        ...FIELD,
        `<Shell id="s" command="field" inputsId="cfg" title=${JSON.stringify(COND_FIELD)} env={{ A: ${JSON.stringify(COND_FIELD)} }} />`,
      ].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.title("s")).toBe("e")
        expect((yield* rb.status("s"))?._tag).toBe("Blocked")
        yield* rb.run("one")
        expect(yield* rb.title("s")).toBe("t")
        expect(previewOf(yield* rb.nextRun, "A")).toBe("t")
      }),
    )
  })
})

const CLOUD_INFO: ProviderInfo = {
  methods: [
    {
      name: "keys",
      label: "Access keys",
      fields: [{ name: "accessKey", label: "Access key", required: true, secret: false }],
    },
  ],
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn" },
  ],
  sources: [],
  requirements: [],
  names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT"],
}

const who = (account: string, role: string | null = "Admin"): Identity => ({
  principal: `arn:cloud::${account}:role/${role ?? "none"}`,
  kind: "role",
  method: "keys",
  targets: {
    account: { id: account, name: `acct-${account}` },
    role: role === null ? null : { id: role, name: role },
  },
})

const cloudEnv: CredentialEnv = {
  values: [
    {
      name: "CLOUD_TOKEN",
      value: Redacted.make("tok-SECRET"),
      sensitive: true,
      to: ["env"],
      file: false,
    },
  ],
  expiresAt: Option.none(),
}

let calls: ProviderCall[] = []

const signingIn = (script: Partial<ScriptedProvider> = {}) => ({
  cloud: (_config: ProviderConfig): ScriptedProvider => ({
    info: CLOUD_INFO,
    env: Effect.succeed(cloudEnv),
    detect: (_sources, { pins }) =>
      Effect.succeed(Option.some({ identity: who(pins["account"] ?? "111"), source: "env" })),
    ...script,
  }),
})

const withCloud = <A>(
  runbook: string,
  scripts: Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>,
  use: UseEnvSession<A>,
): Promise<A> => {
  calls = []
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: {},
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      providers: testCredentialProviders(scripts, calls),
    },
    use,
  )
}

const detectedPins = () =>
  calls.filter((call) => call.method === "detect").map((call) => (call.args[1] as any).pins)

describe("a sign-in prop that reads a field that is not done", () => {
  const COND_FIELD = "{{ if .inputs.name }}111{{ else }}222{{ end }}"
  const runbook = runbookOf(
    '<Script id="one" label="one" writesOutput={["k=v"]} declares={["k"]} />',
    form('<Form id="cfg">', [
      "- name: name",
      "  type: string",
      '  default: "{{ .outputs.one.k }}"',
    ]),
    `<CloudLogin id="cloud" account=${JSON.stringify(COND_FIELD)} inputsId="cfg" />`,
  )

  it("holds the sign-in until the field is done, then reads its arm", async () => {
    await withCloud(runbook, signingIn(), (rb) =>
      Effect.gen(function* () {
        const held = yield* rb.status("cloud")
        expect(held?._tag).toBe("Blocked")
        expect(calls.map((call) => call.method)).toEqual([])
        yield* rb.run("one")
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(detectedPins()).toEqual([{ account: "111" }])
  })
})

describe("a sign-in prop that reads a key a map field lacks", () => {
  const BY_KEY = "{{ if .inputs.tags.account }}111{{ else }}222{{ end }}"
  const runbook = runbookOf(
    form('<Form id="cfg">', ["- name: tags", "  type: map", "  default: {}"]),
    `<CloudLogin id="cloud" account=${JSON.stringify(BY_KEY)} inputsId="cfg" />`,
  )

  it("signs in with the else arm", async () => {
    await withCloud(runbook, signingIn(), (rb) => rb.until("cloud", "Ready"))
    expect(detectedPins()).toEqual([{ account: "222" }])
  })
})
