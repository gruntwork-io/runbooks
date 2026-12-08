/**
 * A task's next run (`ShownView.nextRun`) through the engine: what it shows
 * of the scripts and the `env` a run started now would get, when its
 * version renews and when it stays, that a sensitive value is `Hidden`
 * whatever it reads and leaves the session in no view, event or log, the
 * configuration errors for a next run past what it holds, and the version
 * a Run sends and an agent's approval names.
 */
import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Layer, Logger, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  defineForm,
  defineTask,
  RunbookPath,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import { templateText } from "@runbooks/blocks-core/form"
import { RUN_ENV_LIMITS } from "./envLimits.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import {
  type Approval,
  type ApprovalId,
  Caller,
  type EngineEvent,
  LIMITS,
  type NextRun,
  NextRunVersion,
  type SessionId,
  type SettingsChange,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const toPath = Schema.decodeSync(RunbookPath)

/**
 * A task that runs its `command`, then each file `paths` names, as bash, as
 * Command does; its `note`, a prop it neither shows nor runs, may read
 * outputs. Its run does nothing.
 */
const shell = defineTask({
  name: "Shell",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    command: Schema.optionalKey(Schema.String),
    paths: Schema.optionalKey(Schema.Array(RunbookPath)),
    note: Schema.optionalKey(Schema.String),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: (p) => p.paths ?? [],
  scripts: (p) => [
    ...(p.command === undefined ? [] : [{ _tag: "Prop", prop: "command" } as const]),
    ...(p.paths ?? []).map((path) => ({ _tag: "File", path }) as const),
  ],
  scriptLanguage: () => "bash",
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
})

/** What each `Mint` last published, by its id: a test's look at what went in. */
const minted = new Map<string, Readonly<Record<string, string>>>()

/**
 * A task that publishes, as each output in `keys`, the value of the field of
 * that name in the forms it reads; `secret` names those it declares sensitive.
 */
const mint = defineTask({
  name: "Mint",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    label: Schema.String,
    keys: Schema.Array(Schema.String),
    secret: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: (p) =>
    Object.fromEntries(p.keys.map((key) => [key, { sensitive: p.secret?.includes(key) ?? false }])),
  run: (p, input) =>
    Stream.suspend(() => {
      const outputs = p.keys.flatMap((key): ReadonlyArray<TaskEvent<string>> => {
        const value = input.values.get(key)
        return value === undefined
          ? []
          : [{ _tag: "Output", key, value: templateText(Redacted.value(value)) }]
      })
      minted.set(
        p.label,
        Object.fromEntries(
          outputs.flatMap((event) => (event._tag === "Output" ? [[event.key, event.value]] : [])),
        ),
      )
      return Stream.fromIterable(outputs)
    }),
  instruction: () => [],
})

/**
 * A form whose fields are in the file `path` names, as JSON, as Inputs
 * reads its fields from a file: no `{{ }}` in them makes an edge in the
 * document. Each field is also an output of its name.
 */
const fileForm = defineForm({
  name: "FileForm",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({ path: RunbookPath, fields: Schema.Array(Schema.String) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: (p) => [p.path],
  provides: ["values"],
  effects: [],
  outputs: (p) => Object.fromEntries(p.fields.map((name) => [name, { field: name }])),
  fields: (p, files) =>
    Effect.map(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ToyField)))(
        files.get(p.path) ?? "[]",
      ),
      toyFormSpec,
    ).pipe(Effect.orDie),
})

/** Runs of each `Stall`, by its label. */
const stalls = new Map<string, number>()

/** A task whose first run gives `k` "first", and whose every later run runs until it is cancelled. */
const stall = defineTask({
  name: "Stall",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ label: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: () => ({ k: { sensitive: false } }),
  run: (p) =>
    Stream.suspend(() => {
      const runs = (stalls.get(p.label) ?? 0) + 1
      stalls.set(p.label, runs)
      return runs === 1
        ? Stream.fromIterable<TaskEvent<string>>([{ _tag: "Output", key: "k", value: "first" }])
        : Stream.never
    }),
  instruction: () => [],
})

/** What each `Probe` run got in its environment, by its `command`: a test's look at what went in. */
const probed = new Map<string, Readonly<Record<string, string>>>()

/** A `Shell` whose run notes the environment it got (`probed`). */
const probe = defineTask({
  ...shell,
  name: "Probe",
  run: (p, input) =>
    Stream.suspend(() => {
      probed.set(
        p.command ?? "",
        Object.fromEntries(
          Object.entries(input.env).map(([name, value]) => [name, Redacted.value(value)]),
        ),
      )
      return Stream.empty
    }),
})

/**
 * A task whose run writes `writes` to its `$RUNBOOK_OUTPUT`, a line each,
 * as a script's `echo "key=value" >> "$RUNBOOK_OUTPUT"` does: a line may
 * mark its output `sensitive:`. It declares each of `declares`, none
 * sensitive.
 */
const writer = defineTask({
  name: "Writer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    label: Schema.String,
    writes: Schema.Array(Schema.String),
    declares: Schema.Array(Schema.String),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: (p) => Object.fromEntries(p.declares.map((key) => [key, { sensitive: false }])),
  run: (p, input) =>
    Stream.fromEffectDrain(
      Effect.gen(function* () {
        const at = input.env["RUNBOOK_OUTPUT"]
        if (at === undefined) return yield* new TaskFailed({ message: "No $RUNBOOK_OUTPUT." })
        const fs = yield* FileSystem
        yield* fs
          .appendFile(Redacted.value(at), p.writes.map((line) => `${line}\n`).join(""))
          .pipe(Effect.mapError(() => new TaskFailed({ message: "Not written." })))
      }),
    ),
  instruction: () => [],
})

const REGISTRY = {
  ...TOY_REGISTRY,
  Shell: shell,
  Mint: mint,
  Stall: stall,
  FileForm: fileForm,
  Probe: probe,
  Writer: writer,
}

/** A toy form's block, its fields written as YAML lines. */
const form = (open: string, fields: ReadonlyArray<string>, close = "</Form>") =>
  [open, "```yaml", ...fields, "```", close].join("\n")

/**
 * `program` against an engine for a folder holding `runbook` and `files`,
 * with `settings` as a person set them, and every message the engine logged.
 */
const withEngine = async <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem>,
  files: Readonly<Record<string, string>> = {},
  settings: SettingsChange = {},
): Promise<{ readonly result: A; readonly logged: ReadonlyArray<string> }> => {
  const logged: string[] = []
  const logger = Logger.make(({ message }) => {
    logged.push(Array.isArray(message) ? message.map(String).join(" ") : String(message))
  })
  const result = await Effect.runPromise(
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
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook, ...files }, ["/rb"])),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(Logger.layer([logger])),
    ),
  )
  return { result, logged }
}

/** The runbook's session, opened and trusted, and the commands a test sends it. */
const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  yield* engine.trustSession({ session, hash: trust.hash })
  return yield* commandsFor(session)
})

const commandsFor = (session: SessionId) =>
  Effect.map(Engine, (engine) => {
    const target = (block: string) => ({ session, block: blockId(block) })
    /** The next run each block that has one shows now, by its place. */
    const nextRuns = Effect.map(engine.getSession({ session }), (view) =>
      view.shown.flatMap((shown) => (shown.nextRun === undefined ? [] : [shown.nextRun])),
    )
    return {
      session,
      nextRuns,
      /** The one next run the session shows. */
      nextRun: Effect.map(nextRuns, (all): NextRun => {
        const [only, ...others] = all
        if (only === undefined || others.length > 0) throw new Error(`${all.length} next runs`)
        return only
      }),
      set: (block: string, values: Readonly<Record<string, string>>) =>
        engine.setValues({ ...target(block), values }),
      /** Runs a task, or submits a form, and waits for it to end. */
      run: (block: string) =>
        Effect.andThen(
          engine.runBlock(target(block)),
          engine.waitForBlock({ ...target(block), timeoutMillis: 5_000 }),
        ),
      /** Runs a task, or submits a form, sending `nextRunVersion` if given, and gives what RunBlock answered. */
      start: (block: string, nextRunVersion?: NextRunVersion) =>
        engine.runBlock({
          ...target(block),
          ...(nextRunVersion === undefined ? {} : { nextRunVersion }),
        }),
      wait: (block: string) => engine.waitForBlock({ ...target(block), timeoutMillis: 5_000 }),
      cancel: (block: string) => engine.cancelBlock(target(block)),
      confirm: (block: string) => engine.confirmValues(target(block)),
      approve: (approval: ApprovalId) =>
        engine.resolveApproval({ session, approval, approve: true }),
      /** Every event the session logged, in order. */
      events: Effect.gen(function* () {
        const events: EngineEvent[] = []
        for (let after: number | undefined, more = true; more;) {
          const page = yield* engine.readEvents({
            session,
            timeoutMillis: 0,
            ...(after === undefined ? {} : { after }),
          })
          events.push(...page.events.map(({ event }) => event))
          more = page.events.length > 0
          after = page.next
        }
        return events
      }),
      reset: (block: string) => engine.resetBlock(target(block)),
      /** Enters each value in place of the output `from`'s `key` the task `block` reads (`EnterOutputs`); `null` takes it out. */
      enter: (
        block: string,
        outputs: ReadonlyArray<readonly [from: string, key: string, value: string | null]>,
      ) =>
        engine.enterOutputs({
          ...target(block),
          outputs: outputs.map(([from, key, value]) => ({ block: blockId(from), key, value })),
        }),
      status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
      document: engine.getDocument({ session }),
      close: engine.closeSession({ session }),
    }
  })

/** Each part of each variable of `next`: its text, or its reference's state. */
const statesOf = (next: NextRun) =>
  Object.fromEntries(
    next.env.map(({ name, parts }) => [
      name,
      parts.map((part) => (part._tag === "Text" ? part.text : part.state)),
    ]),
  )

describe("a task's next run", () => {
  it("shows its scripts as the session holds them, each invisible character listed, and its env as a run started now reads it", async () => {
    const runbook = [
      form('<Form id="cfg">', [
        "- name: region",
        "  type: string",
        "  default: eu-west-1",
        "- name: zone",
        "  type: string",
        "  required: true",
      ]),
      '<Mint id="mint" label="mint" keys={["k"]} />',
      '<Shell id="deploy" command={"echo hi\\u200B\\nls"} paths={["scripts/a.sh"]} inputsId={["cfg"]} env={{ REGION: "at {{ .inputs.region }}", ZONE: "{{ .inputs.zone }}", MINTED: "{{ .outputs.mint.k }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        const view = yield* rb.document
        const next = yield* rb.nextRun
        return { hash: view.hash, next }
      }),
      { "/rb/scripts/a.sh": "#!/bin/bash\necho a\u202E\n" },
    )
    expect(result.next.document).toBe(result.hash)
    expect(result.next.scripts).toEqual([
      {
        source: { _tag: "Prop", prop: "command" },
        language: "bash",
        lines: 2,
        invisible: [{ line: 1, column: 8, codePoint: 0x200b }],
      },
      {
        source: { _tag: "File", path: toPath("scripts/a.sh") },
        language: "bash",
        lines: 3,
        invisible: [{ line: 2, column: 7, codePoint: 0x202e }],
      },
    ])
    expect(statesOf(result.next)).toEqual({
      REGION: ["at ", { _tag: "Shown", value: "eu-west-1" }],
      ZONE: [{ _tag: "Waiting" }],
      MINTED: [{ _tag: "Waiting" }],
    })
    expect(result.next.version).toMatch(/^[0-9a-f]{32}$/)
  })

  it("is not shown for a task that runs no script, nor for a block that is no task", async () => {
    const { result } = await withEngine(
      [
        form('<Form id="cfg">', ["- name: region", "  type: string"]),
        '<Mint id="mint" label="mint" keys={["k"]} />',
      ].join("\n\n"),
      Effect.flatMap(opened, (rb) => rb.nextRuns),
    )
    expect(result).toEqual([])
  })

  it("shows what a run reads: a form as it starts until it is submitted, the last form with the field, an output once given, Missing for one not given", async () => {
    const runbook = [
      form('<Form id="cfg">', [
        "- name: zone",
        "  type: string",
        "  required: true",
        "- name: region",
        "  type: string",
        "  default: cfg-region",
      ]),
      form('<Form id="late">', ["- name: region", "  type: string", "  default: late-region"]),
      form('<Form id="src">', ["- name: k", "  type: string", "  default: minted"]),
      '<Mint id="mint" label="mint" keys={["k", "gone"]} inputsId={["src"]} />',
      '<Shell id="deploy" command="echo" inputsId={["cfg", "late"]} env={{ ZONE: "{{ .inputs.zone }}", REGION: "{{ .inputs.region }}", MINTED: "{{ .outputs.mint.k }}", GONE: "{{ .outputs.mint.gone }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("cfg", { zone: "b" })
        const typed = yield* rb.nextRun
        yield* rb.run("cfg")
        yield* rb.run("src")
        yield* rb.run("mint")
        return { typed, submitted: yield* rb.nextRun }
      }),
    )
    expect(statesOf(result.typed)).toEqual({
      ZONE: [{ _tag: "Waiting" }],
      REGION: [{ _tag: "Shown", value: "late-region" }],
      MINTED: [{ _tag: "Waiting" }],
      GONE: [{ _tag: "Waiting" }],
    })
    expect(statesOf(result.submitted)).toEqual({
      ZONE: [{ _tag: "Shown", value: "b" }],
      REGION: [{ _tag: "Shown", value: "late-region" }],
      MINTED: [{ _tag: "Shown", value: "minted" }],
      GONE: [{ _tag: "Missing" }],
    })
  })

  it("shows the outputs a cancelled rerun kept, as a run started now reads them, and Waiting while the rerun runs", async () => {
    const runbook = [
      '<Stall id="stall" label="kept" />',
      '<Shell id="deploy" command="echo" env={{ KEPT: "{{ .outputs.stall.k }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("stall")
        const done = yield* rb.nextRun
        yield* rb.start("stall")
        const rerunning = yield* rb.nextRun
        yield* rb.cancel("stall")
        yield* rb.wait("stall")
        return { done, rerunning, cancelled: yield* rb.nextRun }
      }),
    )
    expect(statesOf(result.done)).toEqual({ KEPT: [{ _tag: "Shown", value: "first" }] })
    expect(statesOf(result.rerunning)).toEqual({ KEPT: [{ _tag: "Waiting" }] })
    expect(statesOf(result.cancelled)).toEqual({ KEPT: [{ _tag: "Shown", value: "first" }] })
  })

  it("is read again from what a reload took: its scripts, and the forms it reads", async () => {
    const runbookWith = (reads: string, command: string) =>
      [
        form('<Form id="a">', ["- name: x", "  type: string", "  default: a0"]),
        form('<Form id="b">', ["- name: x", "  type: string", "  default: b0"]),
        `<Shell id="deploy" command={${JSON.stringify(command)}} inputsId={["${reads}"]} env={{ X: "{{ .inputs.x }}" }} />`,
      ].join("\n\n")
    const { result } = await withEngine(
      runbookWith("a", "echo one"),
      Effect.gen(function* () {
        const engine = yield* Engine
        const files = yield* FileSystem
        const rb = yield* opened
        const before = yield* rb.nextRun
        yield* files.writeFile(RUNBOOK, runbookWith("b", "echo two\u200B"))
        yield* engine.reloadRunbook(rb.session, "read")
        const reloaded = yield* rb.nextRun
        yield* rb.set("a", { x: "a0" })
        const afterA = yield* rb.nextRun
        yield* rb.set("b", { x: "b0" })
        const afterB = yield* rb.nextRun
        return { before, reloaded, afterA, afterB, hash: (yield* rb.document).hash }
      }),
    )
    expect(result.reloaded.document).toBe(result.hash)
    expect(result.reloaded.document).not.toBe(result.before.document)
    expect(result.reloaded.version).not.toBe(result.before.version)
    expect(result.reloaded.scripts[0]?.invisible).toEqual([
      { line: 1, column: 9, codePoint: 0x200b },
    ])
    expect(statesOf(result.reloaded)).toEqual({ X: [{ _tag: "Shown", value: "b0" }] })
    expect(result.afterA.version).toBe(result.reloaded.version)
    expect(result.afterB.version).not.toBe(result.reloaded.version)
  })

  describe("leaves out what passes LIMITS.maxNextRunChars, and tells a variable a run would refuse", () => {
    it("skipping each value from the first that would pass it, and marking a long one tooLarge", async () => {
      const long = "v".repeat(RUN_ENV_LIMITS.variableBytes)
      const runbook = [
        form('<Form id="cfg">', [
          "- name: short",
          "  type: string",
          "  default: s",
          "- name: long",
          "  type: string",
        ]),
        '<Shell id="deploy" command="echo" inputsId={["cfg"]} env={{ FIRST: "{{ .inputs.short }}", LONG: "{{ .inputs.long }}", AFTER: "{{ .inputs.short }}" }} />',
      ].join("\n\n")
      const { result } = await withEngine(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.set("cfg", { long })
          yield* rb.run("cfg")
          return yield* rb.nextRun
        }),
      )
      expect(statesOf(result)).toEqual({
        FIRST: [{ _tag: "Shown", value: "s" }],
        LONG: [{ _tag: "Skipped" }],
        AFTER: [{ _tag: "Skipped" }],
      })
      expect(result.env.map((variable) => variable.tooLarge)).toEqual([
        undefined,
        RUN_ENV_LIMITS.variableBytes + 6,
        undefined,
      ])
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(LIMITS.maxNextRunChars)
    })
  })

  describe("shows a sensitive value as Hidden, whatever it reads", () => {
    const runbook = [
      form('<Form id="cfg">', [
        "- name: pin",
        "  type: string",
        "  sensitive: true",
        '  default: ""',
        "- name: tag",
        "  type: string",
        '  default: ""',
        "- name: key",
        "  type: string",
        "  sensitive: true",
        "  required: true",
        "- name: note",
        "  type: string",
        "  required: true",
      ]),
      '<Shell id="deploy" command="echo" inputsId={["cfg"]} env={{ PIN: "{{ .inputs.pin }}", TAG: "{{ .inputs.tag }}", KEY: "{{ .inputs.key }}", NOTE: "{{ .inputs.note }}" }} />',
    ].join("\n\n")

    it("empty, where a plain field shows empty, and waiting, where a plain one shows Waiting", async () => {
      const { result } = await withEngine(
        runbook,
        Effect.flatMap(opened, (rb) => rb.nextRun),
      )
      expect(statesOf(result)).toEqual({
        PIN: [{ _tag: "Hidden" }],
        TAG: [{ _tag: "Shown", value: "" }],
        KEY: [{ _tag: "Hidden" }],
        NOTE: [{ _tag: "Waiting" }],
      })
    })

    it("too long for a run, with no tooLarge to tell its size, where a plain one has one", async () => {
      const long = "p".repeat(RUN_ENV_LIMITS.variableBytes)
      const { result } = await withEngine(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.set("cfg", { pin: long, tag: long, key: "k", note: "n" })
          yield* rb.run("cfg")
          return yield* rb.nextRun
        }),
      )
      expect(statesOf(result)).toMatchObject({
        PIN: [{ _tag: "Hidden" }],
        TAG: [{ _tag: "Skipped" }],
      })
      expect(result.env.map((variable) => [variable.name, variable.tooLarge])).toEqual([
        ["PIN", undefined],
        ["TAG", RUN_ENV_LIMITS.variableBytes + 5],
        ["KEY", undefined],
        ["NOTE", undefined],
      ])
    })

    it("too long for a run, which fails naming it, but no size that counts it", async () => {
      // PIN is 3 + 1 + 131,074 + 1 bytes as NAME=value with its NUL; TAG 3 + 1 + 131,072 + 1.
      const pin = "p".repeat(RUN_ENV_LIMITS.variableBytes + 2)
      const tag = "t".repeat(RUN_ENV_LIMITS.variableBytes)
      const { result, logged } = await withEngine(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* rb.set("cfg", { pin, tag, key: "k", note: "n" })
          yield* rb.run("cfg")
          yield* rb.run("deploy")
          return { status: yield* rb.status("deploy"), events: yield* rb.events }
        }),
      )
      const message =
        result.status?._tag === "Failed" && result.status.error._tag === "TaskFailed"
          ? result.status.error.message
          : ""
      expect(message).toContain(
        `PIN in env is over the ${RUN_ENV_LIMITS.variableBytes} bytes a process can take for one variable, as NAME=value with its NUL. It reads a sensitive value, so its size is not told.`,
      )
      expect(message).toContain(`TAG in env is ${RUN_ENV_LIMITS.variableBytes + 5} bytes`)
      const told = [
        message,
        ...result.events.flatMap((event) =>
          event._tag === "BlockStatusChanged" ? [JSON.stringify(event)] : [],
        ),
        ...logged,
      ].join("\n")
      expect(told).toContain(message)
      for (const size of [RUN_ENV_LIMITS.variableBytes + 7, RUN_ENV_LIMITS.variableBytes + 2])
        expect(told).not.toContain(String(size))
    })
  })

  it("leaves a sensitive value, a field's and an output's, in no view, event or log", async () => {
    const SECRET = "fake-secret-c41d"
    const runbook = [
      form('<Form id="creds">', [
        "- name: token",
        "  type: string",
        "  sensitive: true",
        "- name: region",
        "  type: string",
        "  default: eu",
      ]),
      form('<Form id="relay" inputsId={["creds"]}>', [
        "- name: copy",
        "  type: string",
        '  default: "{{ .inputs.token }}"',
      ]),
      '<Mint id="mint" label="mint" keys={["token"]} secret={["token"]} inputsId={["creds"]} />',
      '<Shell id="deploy" command="echo" inputsId={["creds"]} env={{ TOKEN: "{{ .inputs.token }}", MINTED: "{{ .outputs.mint.token }}", RELAYED: "{{ .outputs.relay.copy }}", REGION: "{{ .inputs.region }}" }} />',
    ].join("\n\n")
    const { result, logged } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened
        const recording = yield* Effect.forkChild(
          Stream.runCollect(engine.events({ session: rb.session })),
        )
        yield* rb.set("creds", { token: SECRET })
        yield* rb.run("creds")
        const waiting = yield* rb.nextRun
        yield* rb.run("relay")
        yield* rb.run("mint")
        const next = yield* rb.nextRun
        const session = yield* engine.getSession({ session: rb.session })
        const pages: unknown[] = []
        for (let after: number | undefined, more = true; more;) {
          const page = yield* engine.readEvents({
            session: rb.session,
            timeoutMillis: 0,
            ...(after === undefined ? {} : { after }),
          })
          pages.push(page)
          more = page.events.length > 0
          after = page.next
        }
        yield* rb.close
        const events = yield* Fiber.join(recording)
        return { waiting, next, session, pages, events }
      }),
    )
    expect(minted.get("mint")).toEqual({ token: SECRET })
    // Declared sensitive, an output is Hidden while it waits; a form's, once it holds a sensitive value.
    expect(statesOf(result.waiting)).toEqual({
      TOKEN: [{ _tag: "Hidden" }],
      MINTED: [{ _tag: "Hidden" }],
      RELAYED: [{ _tag: "Waiting" }],
      REGION: [{ _tag: "Shown", value: "eu" }],
    })
    expect(statesOf(result.next)).toEqual({
      TOKEN: [{ _tag: "Hidden" }],
      MINTED: [{ _tag: "Hidden" }],
      RELAYED: [{ _tag: "Hidden" }],
      REGION: [{ _tag: "Shown", value: "eu" }],
    })
    const shownChanged = result.events.filter(({ event }) => event._tag === "ShownChanged")
    expect(shownChanged.length).toBeGreaterThan(1)
    for (const read of [result.session, result.pages, result.events, logged])
      expect(JSON.stringify(read)).not.toContain(SECRET)
  })

  describe("keeps its version until what it reads moves", () => {
    const runbook = [
      form('<Form id="cfg">', [
        "- name: token",
        "  type: string",
        "  sensitive: true",
        "  default: t0",
        "- name: region",
        "  type: string",
        "  default: eu",
      ]),
      form('<Form id="far">', ["- name: base", "  type: string", "  default: b0"]),
      form('<Form id="near" inputsId={["far"]}>', [
        "- name: derived",
        "  type: string",
        '  default: "{{ .inputs.base }}-d"',
      ]),
      form('<Form id="src">', ["- name: k", "  type: string", "  default: k0"]),
      form('<Form id="unread">', ["- name: x", "  type: string", "  default: x0"]),
      form(
        '<Publisher id="pub" outputs={{ p: "v" }}>',
        ["- name: v", "  type: string", "  default: pv"],
        "</Publisher>",
      ),
      '<Mint id="mint" label="mint" keys={["k"]} inputsId={["src"]} />',
      '<Mint id="elsewhere" label="elsewhere" keys={["k"]} inputsId={["src"]} />',
      '<Shell id="deploy" command="echo" inputsId={["cfg", "near"]} note="{{ .outputs.pub.p }} {{ .outputs.mint.k }}" env={{ TOKEN: "{{ .inputs.token }}", REGION: "{{ .inputs.region }}", DERIVED: "{{ .inputs.derived }}" }} />',
    ].join("\n\n")

    /** The version before and after `step`, and whether the next run drafted otherwise. */
    const across = <E>(
      before: (rb: Effect.Success<typeof opened>) => Effect.Effect<unknown, E, Engine | Caller>,
      step: (rb: Effect.Success<typeof opened>) => Effect.Effect<unknown, E, Engine | Caller>,
    ) =>
      withEngine(
        runbook,
        Effect.gen(function* () {
          const rb = yield* opened
          yield* before(rb)
          const was = yield* rb.nextRun
          yield* step(rb)
          const now = yield* rb.nextRun
          const { version: _was, ...wasRest } = was
          const { version: _now, ...nowRest } = now
          return {
            renewed: was.version !== now.version,
            sameDraft: JSON.stringify(wasRest) === JSON.stringify(nowRest),
          }
        }),
      ).then(({ result }) => result)

    const nothing = () => Effect.void

    it("renews on a SetValues to a form it reads, the value the same or not", async () => {
      expect(await across(nothing, (rb) => rb.set("cfg", { region: "eu" }))).toEqual({
        renewed: true,
        sameDraft: true,
      })
      expect(await across(nothing, (rb) => rb.set("cfg", { token: "t0" }))).toEqual({
        renewed: true,
        sameDraft: true,
      })
      expect(await across(nothing, (rb) => rb.set("cfg", { region: "us" }))).toMatchObject({
        renewed: true,
      })
    })

    it("renews on outputs a form it reads reads, its fields in a file", async () => {
      const { result } = await withEngine(
        [
          '<FileForm id="fields" path="fields.json" fields={["x", "alias"]} />',
          form('<Form id="src">', ["- name: k", "  type: string", "  default: k0"]),
          '<Mint id="mint" label="mint" keys={["k"]} inputsId={["src"]} />',
          '<Shell id="deploy" command="echo" inputsId={["fields"]} env={{ X: "{{ .inputs.x }}" }} />',
        ].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened
          const was = yield* rb.nextRun
          yield* rb.run("mint")
          return { was, now: yield* rb.nextRun }
        }),
        {
          "/rb/fields.json": JSON.stringify([
            { name: "x", type: "string", default: "x0" },
            { name: "alias", type: "string", default: "{{ .outputs.mint.k }}" },
          ]),
        },
      )
      expect(statesOf(result.now)).toEqual(statesOf(result.was))
      expect(result.now.version).not.toBe(result.was.version)
    })

    it("renews on a SetValues to a form a form it reads reads, through a linked default", async () => {
      expect(await across(nothing, (rb) => rb.set("far", { base: "b0" }))).toEqual({
        renewed: true,
        sameDraft: true,
      })
    })

    it("renews on outputs a block it reads publishes or withdraws: a form's and a task's", async () => {
      expect(await across(nothing, (rb) => rb.run("pub"))).toEqual({
        renewed: true,
        sameDraft: true,
      })
      expect(
        await across(
          (rb) => rb.run("pub"),
          (rb) => rb.reset("pub"),
        ),
      ).toEqual({
        renewed: true,
        sameDraft: true,
      })
      expect(
        await across(
          (rb) => rb.run("src"),
          (rb) => rb.run("mint"),
        ),
      ).toEqual({
        renewed: true,
        sameDraft: true,
      })
      expect(
        await across(
          (rb) => Effect.andThen(rb.run("src"), rb.run("mint")),
          (rb) => rb.run("mint"),
        ),
      ).toEqual({ renewed: true, sameDraft: true })
    })

    it("stays on a SetValues to a form it does not read, nor a form only a task it reads reads", async () => {
      expect(await across(nothing, (rb) => rb.set("unread", { x: "x1" }))).toEqual({
        renewed: false,
        sameDraft: true,
      })
      expect(await across(nothing, (rb) => rb.set("src", { k: "k1" }))).toEqual({
        renewed: false,
        sameDraft: true,
      })
    })

    it("stays on another block's run, and however often it is read", async () => {
      expect(
        await across(
          (rb) => rb.run("src"),
          (rb) => rb.run("elsewhere"),
        ),
      ).toEqual({
        renewed: false,
        sameDraft: true,
      })
      expect(
        await across(nothing, (rb) => Effect.andThen(rb.nextRuns, rb.status("deploy"))),
      ).toEqual({ renewed: false, sameDraft: true })
    })

    it("is new in a session opened again", async () => {
      const { result } = await withEngine(
        runbook,
        Effect.gen(function* () {
          const engine = yield* Engine
          const first = yield* opened
          const was = yield* first.nextRun
          yield* first.close
          const again = yield* engine.openSession({ path: RUNBOOK })
          if (again._tag !== "Opened") throw new Error("not opened again")
          const now = yield* (yield* commandsFor(again.session.session)).nextRun
          return { was, now }
        }),
      )
      expect(result.now.version).not.toBe(result.was.version)
      const { version: _was, ...was } = result.was
      const { version: _now, ...now } = result.now
      expect(now).toEqual(was)
    })
  })

  describe("is a configuration error past what it holds, at the block's open", () => {
    const scripts = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [`/rb/s/${at}.sh`, "echo"]))
    const paths = (count: number) =>
      JSON.stringify(Array.from({ length: count }, (_, at) => `s/${at}.sh`))
    const env = (count: number) =>
      `{ ${Array.from({ length: count }, (_, at) => `V${at}: "x"`).join(", ")} }`

    it("for more scripts than it holds, or variables, or parts, or characters, each at its env", async () => {
      const parts = Array.from({ length: LIMITS.maxEnvParts + 1 }, (_, at) =>
        at % 2 === 0 ? "x" : "{{ .outputs.mint.k }}",
      ).join("")
      const { result } = await withEngine(
        [
          `<Shell id="four" paths={${paths(LIMITS.maxNextRunScripts)}} />`,
          `<Shell id="five" paths={${paths(LIMITS.maxNextRunScripts + 1)}} />`,
          `<Shell id="most" command="echo" env={${env(LIMITS.maxNextRunEnv)}} />`,
          `<Shell id="wide" command="echo" env={${env(LIMITS.maxNextRunEnv + 1)}} />`,
          `<Shell id="parts" command="echo" env={{ A: ${JSON.stringify(parts)} }} />`,
          `<Shell id="long" command="echo" env={{ A: "${"w".repeat(LIMITS.maxNextRunChars)}" }} />`,
          '<Mint id="mint" label="mint" keys={["k"]} />',
        ].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened
          const document = yield* rb.document
          return {
            errors: document.blocks.map((block) =>
              block._tag === "Misconfigured"
                ? block.errors.map((error) => [error.code, error.location.prop, error.message])
                : [],
            ),
            statuses: [
              yield* rb.status("four"),
              yield* rb.status("five"),
              yield* rb.status("most"),
              yield* rb.status("wide"),
              yield* rb.status("parts"),
              yield* rb.status("long"),
            ],
            nextRuns: (yield* rb.nextRuns).length,
          }
        }),
        scripts(LIMITS.maxNextRunScripts + 1),
      )
      expect(result.errors).toEqual([
        [],
        [["badProp", undefined, "It runs 5 scripts, more than the 4 Runbooks shows before a run."]],
        [],
        [
          [
            "badProp",
            "env",
            "Its `env` sets 257 variables, more than the 256 Runbooks shows before a run.",
          ],
        ],
        [
          [
            "badProp",
            "env",
            "Its `env` writes A in 257 parts, text and `{{ }}` values, more than the 256 Runbooks shows before a run.",
          ],
        ],
        [
          [
            "badProp",
            "env",
            expect.stringMatching(
              /^What Runbooks shows before a run, its scripts' details and its `env` with every value left out, comes to \d+ characters, more than the 65536 it holds\. Write `env` shorter\.$/,
            ),
          ],
        ],
        [],
      ])
      expect(result.statuses.map((status) => status?._tag)).toEqual([
        "Idle",
        "Misconfigured",
        "Idle",
        "Misconfigured",
        "Misconfigured",
        "Misconfigured",
      ])
      expect(result.nextRuns).toBe(2)
    })
  })

  describe("checks the version a Run sends (`RunBlock.nextRunVersion`)", () => {
    /** A version no next run was given. */
    const NEVER = Schema.decodeSync(NextRunVersion)("0".repeat(32))
    const config = form('<Form id="cfg">', ["- name: region", "  type: string", "  default: eu"])

    it("starts a run that sends the version shown; refuses NextRunChanged one that sends another, and starts nothing", async () => {
      const { result } = await withEngine(
        [
          config,
          '<Shell id="deploy" command="echo" inputsId={["cfg"]} env={{ REGION: "{{ .inputs.region }}" }} />',
        ].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened
          const was = (yield* rb.nextRun).version
          yield* rb.set("cfg", { region: "us" })
          const now = (yield* rb.nextRun).version
          const stale = yield* rb.start("deploy", was)
          const never = yield* rb.start("deploy", NEVER)
          const idle = yield* rb.status("deploy")
          const fresh = yield* rb.start("deploy", now)
          return { renewed: was !== now, stale, never, idle, fresh }
        }),
      )
      expect(result.renewed).toBe(true)
      expect(result.stale).toEqual({ _tag: "Refused", reason: { _tag: "NextRunChanged" } })
      expect(result.never).toEqual({ _tag: "Refused", reason: { _tag: "NextRunChanged" } })
      expect(result.idle).toEqual({ _tag: "Idle" })
      expect(result.fresh._tag).toBe("Started")
    })

    it("refuses NextRunChanged the version shown before a reload, though the reload changes nothing the task's next run shows", async () => {
      // `other` names a file that is missing, then there and unreadable: it hashes the same, and reads differently.
      const other = '<Shell id="other" paths={["locked.sh"]} />'
      const deploy =
        '<Shell id="deploy" command="echo" inputsId={["cfg"]} env={{ REGION: "{{ .inputs.region }}" }} />'
      const { result } = await withEngine(
        [config, deploy, other].join("\n\n"),
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened
          const was = yield* rb.nextRun
          const hash = (yield* engine.getSession({ session: rb.session })).trust.hash
          yield* (yield* FileSystem).writeFile("/rb/locked.sh", "echo locked", { mode: 0o200 })
          const reloaded = yield* engine.reloadRunbook(rb.session, "read")
          const now = yield* rb.nextRun
          const rehashed = (yield* engine.getSession({ session: rb.session })).trust.hash
          const stale = yield* rb.start("deploy", was.version)
          const fresh = yield* rb.start("deploy", now.version)
          return { reloaded, sameHash: hash === rehashed, was, now, stale, fresh }
        }),
      )
      expect(result.reloaded).toEqual({ _tag: "Reloaded" })
      expect(result.sameHash).toBe(true)
      expect({ ...result.now, version: result.was.version }).toEqual(result.was)
      expect(result.now.version).not.toBe(result.was.version)
      expect(result.stale).toEqual({ _tag: "Refused", reason: { _tag: "NextRunChanged" } })
      expect(result.fresh._tag).toBe("Started")
    })

    it("after every other refusal; and refuses any version for a form or a task that has no next run", async () => {
      const { result } = await withEngine(
        [
          config,
          '<Mint id="mint" label="mint" keys={["region"]} inputsId={["cfg"]} />',
          '<Shell id="deploy" command="echo" note="{{ .outputs.mint.region }}" />',
          '<Shell id="bad" paths={["missing.sh"]} />',
        ].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened
          const shown = (yield* rb.nextRun).version
          return {
            blocked: yield* rb.start("deploy", NEVER),
            misconfigured: yield* rb.start("bad", NEVER),
            form: yield* rb.start("cfg", NEVER),
            task: yield* rb.start("mint", shown),
            submitted: yield* rb.start("cfg"),
            minted: yield* rb.start("mint"),
          }
        }),
      )
      expect(result.blocked).toMatchObject({ _tag: "Refused", reason: { _tag: "Blocked" } })
      expect(result.misconfigured).toEqual({ _tag: "Refused", reason: { _tag: "Misconfigured" } })
      expect(result.form).toEqual({ _tag: "Refused", reason: { _tag: "NextRunChanged" } })
      expect(result.task).toEqual({ _tag: "Refused", reason: { _tag: "NextRunChanged" } })
      expect(result.submitted).toEqual({ _tag: "Submitted" })
      expect(result.minted._tag).toBe("Started")
    })

    describe("and an agent's run asks approval for the version it was asked against", () => {
      const AGENTS: SettingsChange = { agentAccess: true }
      const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
        Effect.provideService(command, Caller, { origin: "agent" })
      const runbook = [
        form('<Form id="far">', ["- name: base", "  type: string", "  default: b0"]),
        form('<Form id="near" inputsId={["far"]}>', [
          "- name: derived",
          "  type: string",
          '  default: "{{ .inputs.base }}-d"',
        ]),
        '<Shell id="deploy" command="echo" inputsId={["near"]} env={{ DERIVED: "{{ .inputs.derived }}" }} />',
      ].join("\n\n")

      type ApprovalSeen =
        | { readonly requested: Approval }
        | { readonly resolved: ApprovalId; readonly approved: boolean }

      /** The approvals requested and resolved in `events`, in order. */
      const approvalsIn = (events: ReadonlyArray<EngineEvent>): ReadonlyArray<ApprovalSeen> =>
        events.flatMap((event): ReadonlyArray<ApprovalSeen> => {
          if (event._tag === "ApprovalRequested") return [{ requested: event.approval }]
          if (event._tag === "ApprovalResolved")
            return [{ resolved: event.approval, approved: event.approved }]
          return []
        })

      it("refusing a stale version before asking, and withdrawing the approval once the version renews", async () => {
        const { result } = await withEngine(
          runbook,
          Effect.gen(function* () {
            const rb = yield* opened
            yield* rb.run("far")
            yield* rb.run("near")
            yield* asAgent(rb.confirm("near"))
            const shown = (yield* rb.nextRun).version
            const stale = yield* asAgent(rb.start("deploy", NEVER))
            const asked = yield* asAgent(rb.start("deploy", shown))
            const before = yield* rb.events
            // The same value: the version renews all the same, and so the approval goes.
            yield* rb.set("far", { base: "b0" })
            const renewed = (yield* rb.nextRun).version
            const after = yield* rb.events
            const again = yield* asAgent(rb.start("deploy"))
            const started =
              again._tag === "AwaitingApproval" ? yield* rb.approve(again.approval) : undefined
            yield* rb.wait("deploy")
            return {
              shown,
              renewed,
              stale,
              asked,
              before: approvalsIn(before),
              after: approvalsIn(after.slice(before.length)),
              last: approvalsIn((yield* rb.events).slice(after.length)),
              again,
              started,
              status: yield* rb.status("deploy"),
            }
          }),
          {},
          AGENTS,
        )
        expect(result.stale).toEqual({ _tag: "Refused", reason: { _tag: "NextRunChanged" } })
        if (result.asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(result.asked))
        const approval = result.asked.approval
        expect(result.before).toEqual([
          {
            requested: {
              approval,
              block: blockId("deploy"),
              action: "run",
              nextRunVersion: result.shown,
            },
          },
        ])
        expect(result.renewed).not.toBe(result.shown)
        expect(result.after).toEqual([{ resolved: approval, approved: false }])
        if (result.again._tag !== "AwaitingApproval") throw new Error(JSON.stringify(result.again))
        expect(result.last).toEqual([
          {
            requested: {
              approval: result.again.approval,
              block: blockId("deploy"),
              action: "run",
              nextRunVersion: result.renewed,
            },
          },
          { resolved: result.again.approval, approved: true },
        ])
        expect(result.status).toEqual({ _tag: "Done", outcome: "success" })
      })

      it("and none for a task that has no next run", async () => {
        const { result } = await withEngine(
          [config, '<Mint id="mint" label="mint" keys={["region"]} inputsId={["cfg"]} />'].join(
            "\n\n",
          ),
          Effect.gen(function* () {
            const rb = yield* opened
            yield* rb.run("cfg")
            yield* asAgent(rb.confirm("cfg"))
            yield* asAgent(rb.start("mint"))
            return approvalsIn(yield* rb.events)
          }),
          {},
          AGENTS,
        )
        expect(result).toEqual([
          { requested: { approval: expect.any(String), block: blockId("mint"), action: "run" } },
        ])
      })
    })
  })
})

describe("a value a person enters in place of an output a task's env reads", () => {
  const waitingFor = (block: string) =>
    ({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId(block), capability: "run" }],
    }) as const

  it("is what the next run shows, hidden until the output's block gives the output as it may be a secret, and a run gets it; the task no longer waits for that block; null puts the output back", async () => {
    probed.clear()
    stalls.clear()
    const runbook = [
      '<Stall id="give" label="give" />',
      '<Probe id="use" command="use" env={{ GOT: "at {{ .outputs.give.k }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        const before = yield* rb.nextRun
        const waiting = yield* rb.status("use")
        const entered = yield* rb.enter("use", [["give", "k", "typed"]])
        const next = yield* rb.nextRun
        const ready = yield* rb.status("use")
        yield* rb.run("use")
        const ranTyped = probed.get("use")?.["GOT"]
        // The output's block runs and gives the output: what was entered stays until it is taken out.
        yield* rb.run("give")
        const afterGive = yield* rb.nextRun
        yield* rb.run("use")
        const ranAfterGive = probed.get("use")?.["GOT"]
        const putBack = yield* rb.enter("use", [["give", "k", null]])
        const back = yield* rb.nextRun
        yield* rb.run("use")
        return {
          before,
          waiting,
          entered,
          next,
          ready,
          ranTyped,
          afterGive,
          ranAfterGive,
          putBack,
          back,
          ranBack: probed.get("use")?.["GOT"],
        }
      }),
    )
    expect(statesOf(result.before)).toEqual({ GOT: ["at ", { _tag: "Waiting" }] })
    expect(result.waiting).toEqual(waitingFor("give"))
    expect(result.entered).toEqual({ rejected: [] })
    expect(statesOf(result.next)).toEqual({
      GOT: ["at ", { _tag: "Entered", value: { _tag: "Hidden" } }],
    })
    expect(result.next.version).not.toBe(result.before.version)
    expect(result.ready?._tag).toBe("Idle")
    expect(result.ranTyped).toBe("at typed")
    expect(statesOf(result.afterGive)).toEqual({
      GOT: ["at ", { _tag: "Entered", value: { _tag: "Shown", value: "typed" } }],
    })
    expect(result.ranAfterGive).toBe("at typed")
    expect(result.putBack).toEqual({ rejected: [] })
    expect(statesOf(result.back)).toEqual({ GOT: ["at ", { _tag: "Shown", value: "first" }] })
    expect(result.ranBack).toBe("at first")
  })

  it("keeps a task waiting for a block it also names in dependsOn, and for an output of that block it has no value in place of", async () => {
    stalls.clear()
    const runbook = [
      '<Stall id="give" label="give" />',
      '<Stall id="other" label="other" />',
      '<Mint id="pair" label="pair" keys={["k", "j"]} />',
      '<Probe id="named" command="named" dependsOn={["give"]} env={{ GOT: "{{ .outputs.give.k }}" }} />',
      '<Probe id="both" command="both" env={{ ONE: "{{ .outputs.give.k }}", TWO: "{{ .outputs.other.k }}" }} />',
      '<Probe id="half" command="half" env={{ ONE: "{{ .outputs.pair.k }}", TWO: "{{ .outputs.pair.j }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.enter("named", [["give", "k", "typed"]])
        yield* rb.enter("both", [["give", "k", "typed"]])
        // One of the two outputs of one block its env reads.
        yield* rb.enter("half", [["pair", "k", "typed"]])
        return {
          named: yield* rb.status("named"),
          both: yield* rb.status("both"),
          half: yield* rb.status("half"),
          run: yield* rb.start("half"),
        }
      }),
    )
    expect(result.named).toEqual(waitingFor("give"))
    expect(result.both).toEqual(waitingFor("other"))
    expect(result.half).toEqual(waitingFor("pair"))
    expect(result.run).toMatchObject({
      _tag: "Refused",
      reason: { _tag: "Blocked", by: [{ _tag: "WaitingFor", block: blockId("pair") }] },
    })
  })

  it("rejects an output the task's env doesn't read, takes null for any, and refuses a block that is no task", async () => {
    const runbook = [
      '<Mint id="give" label="give" keys={["k", "other"]} />',
      form('<Form id="cfg">', ["- name: region", "  type: string"]),
      '<Probe id="use" command="use" note="{{ .outputs.give.other }}" env={{ GOT: "{{ .outputs.give.k }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        const before = yield* rb.nextRun
        const answer = yield* rb.enter("use", [
          ["give", "other", "read by note only"],
          ["cfg", "region", "not an output it reads"],
          ["give", "unknown", null],
          ["give", "k", "typed"],
        ])
        const wrong = yield* Effect.flip(rb.enter("cfg", [["give", "k", "typed"]]))
        return { before, answer, wrong, next: yield* rb.nextRun }
      }),
    )
    expect(result.answer).toEqual({
      rejected: [
        { block: blockId("give"), key: "other", reason: "notRead" },
        { block: blockId("cfg"), key: "region", reason: "notRead" },
      ],
    })
    expect(result.wrong._tag).toBe("WrongClass")
    expect(statesOf(result.next)).toEqual({
      GOT: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
    })
  })

  it("keeps a value entered for a sensitive output Hidden, out of every view, event and log, and gives it to a run", async () => {
    probed.clear()
    const SECRET = "typed-secret-9e1f"
    const runbook = [
      '<Mint id="mint" label="mint" keys={["token"]} secret={["token"]} />',
      '<Probe id="use" command="use" env={{ TOKEN: "{{ .outputs.mint.token }}" }} />',
    ].join("\n\n")
    const { result, logged } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened
        yield* rb.enter("use", [["mint", "token", SECRET]])
        const next = yield* rb.nextRun
        yield* rb.run("use")
        const session = yield* engine.getSession({ session: rb.session })
        return { next, session, events: yield* rb.events }
      }),
    )
    expect(statesOf(result.next)).toEqual({
      TOKEN: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
    })
    expect(probed.get("use")?.["TOKEN"]).toBe(SECRET)
    for (const read of [result.session, result.events, logged])
      expect(JSON.stringify(read)).not.toContain(SECRET)
  })

  it("stays through a reset of the task and of the output's block", async () => {
    stalls.clear()
    const runbook = [
      '<Stall id="give" label="give" />',
      '<Probe id="use" command="use" env={{ GOT: "{{ .outputs.give.k }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("give")
        yield* rb.enter("use", [["give", "k", "typed"]])
        yield* rb.run("use")
        yield* rb.reset("use")
        const afterUse = yield* rb.nextRun
        yield* rb.reset("give")
        return { afterUse, next: yield* rb.nextRun, status: yield* rb.status("use") }
      }),
    )
    expect(statesOf(result.afterUse)).toEqual({
      GOT: [{ _tag: "Entered", value: { _tag: "Shown", value: "typed" } }],
    })
    // With the output gone, what was entered in its place stays, hidden until the block gives it again.
    expect(statesOf(result.next)).toEqual({
      GOT: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
    })
    expect(result.status?._tag).toBe("Idle")
  })

  it("hides a value entered before its block ran once the run writes that output sensitive, though the block declares it plain", async () => {
    probed.clear()
    const runbook = [
      '<Writer id="w" label="w" writes={["sensitive:plain=P-REAL", "other=O-REAL"]} declares={["plain", "other"]} />',
      '<Probe id="use" command="use" env={{ PLAIN: "{{ .outputs.w.plain }}", OTHER: "{{ .outputs.w.other }}" }} />',
    ].join("\n\n")
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened
        yield* rb.enter("use", [["w", "plain", "typed-plain"]])
        const before = yield* rb.nextRun
        yield* rb.run("w")
        const after = yield* rb.nextRun
        yield* rb.run("use")
        const session = yield* engine.getSession({ session: rb.session })
        return { before, after, session, events: yield* rb.events }
      }),
    )
    expect(statesOf(result.before)).toEqual({
      PLAIN: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
      OTHER: [{ _tag: "Waiting" }],
    })
    expect(statesOf(result.after)).toEqual({
      PLAIN: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
      OTHER: [{ _tag: "Shown", value: "O-REAL" }],
    })
    expect(probed.get("use")).toMatchObject({ PLAIN: "typed-plain", OTHER: "O-REAL" })
    for (const read of [result.session, result.events])
      expect(JSON.stringify(read)).not.toContain("typed-plain")
  })

  it(`enters values that come to ${LIMITS.maxValuesChars} characters as the session saves them, and rejects one more`, async () => {
    const runbook = [
      '<Mint id="give" label="give" keys={["k"]} />',
      '<Probe id="use" command="use" env={{ GOT: "{{ .outputs.give.k }}" }} />',
    ].join("\n\n")
    // What the session saves of one value (`SavedEntered`), but the value.
    const around = JSON.stringify({ outputs: { give: { k: { value: "", sensitive: false } } } })
    const most = "m".repeat(LIMITS.maxValuesChars - around.length)
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        const over = yield* rb.enter("use", [["give", "k", `${most}m`]])
        const overNext = yield* rb.nextRun
        const at = yield* rb.enter("use", [["give", "k", most]])
        return { over, overNext, at, next: yield* rb.nextRun }
      }),
    )
    expect(result.over).toEqual({
      rejected: [{ block: blockId("give"), key: "k", reason: "tooLarge" }],
    })
    expect(statesOf(result.overNext)).toEqual({ GOT: [{ _tag: "Waiting" }] })
    expect(result.at).toEqual({ rejected: [] })
    expect(statesOf(result.next)).toEqual({
      GOT: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
    })
  })

  it(`rejects what would take the block's entered values past ${LIMITS.maxValuesChars} characters, entering none of it`, async () => {
    const runbook = [
      '<Mint id="give" label="give" keys={["k", "j"]} />',
      '<Probe id="use" command="use" env={{ ONE: "{{ .outputs.give.k }}", TWO: "{{ .outputs.give.j }}" }} />',
    ].join("\n\n")
    const half = "h".repeat(LIMITS.maxValuesChars / 2)
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        const first = yield* rb.enter("use", [["give", "k", half]])
        const second = yield* rb.enter("use", [["give", "j", half]])
        return { first, second, next: yield* rb.nextRun }
      }),
    )
    expect(result.first).toEqual({ rejected: [] })
    expect(result.second).toEqual({
      rejected: [{ block: blockId("give"), key: "j", reason: "tooLarge" }],
    })
    expect(statesOf(result.next)["TWO"]).toEqual([{ _tag: "Waiting" }])
    expect(statesOf(result.next)["ONE"]?.[0]).toMatchObject({ _tag: "Entered" })
  })

  it("withdraws an agent's approval asked against the next run it changes", async () => {
    const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      Effect.provideService(command, Caller, { origin: "agent" })
    const runbook = [
      '<Stall id="give" label="give" />',
      '<Probe id="use" command="use" env={{ GOT: "{{ .outputs.give.k }}" }} />',
    ].join("\n\n")
    stalls.clear()
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("give")
        const asked = yield* asAgent(rb.start("use"))
        yield* rb.enter("use", [["give", "k", "typed"]])
        const refused = yield* Effect.flip(asAgent(rb.enter("use", [["give", "k", "agent's"]])))
        return { asked, events: yield* rb.events, refused, next: yield* rb.nextRun }
      }),
      {},
      { agentAccess: true },
    )
    if (result.asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(result.asked))
    const { approval } = result.asked
    expect(
      result.events.flatMap((event) =>
        event._tag === "ApprovalResolved" && event.approval === approval ? [event.approved] : [],
      ),
    ).toEqual([false])
    expect(result.refused).toMatchObject({
      _tag: "Forbidden",
      command: "EnterOutputs",
      origin: "agent",
      reason: "personOnly",
    })
    expect(statesOf(result.next)).toEqual({
      GOT: [{ _tag: "Entered", value: { _tag: "Shown", value: "typed" } }],
    })
  })

  it("withdraws an agent's approval when a value too long to show is swapped for another, which the next run draws the same", async () => {
    const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      Effect.provideService(command, Caller, { origin: "agent" })
    const runbook = [
      '<Stall id="give" label="give" />',
      '<Probe id="use" command="use" env={{ GOT: "{{ .outputs.give.k }}" }} />',
    ].join("\n\n")
    // Each past `LIMITS.maxNextRunChars`, so the next run shows neither.
    const [first, second] = ["A", "B"].map((letter) => letter.repeat(100_000))
    stalls.clear()
    probed.clear()
    const { result } = await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("give")
        yield* rb.enter("use", [["give", "k", first!]])
        const asked = yield* asAgent(rb.start("use"))
        const before = yield* rb.nextRun
        yield* rb.enter("use", [["give", "k", second!]])
        const after = yield* rb.nextRun
        yield* rb.run("use")
        return { asked, before, after, events: yield* rb.events }
      }),
      {},
      { agentAccess: true },
    )
    if (result.asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(result.asked))
    const { approval } = result.asked
    for (const next of [result.before, result.after])
      expect(statesOf(next)).toEqual({ GOT: [{ _tag: "Entered", value: { _tag: "Skipped" } }] })
    expect(result.after.version).not.toBe(result.before.version)
    expect(
      result.events.flatMap((event) =>
        event._tag === "ApprovalResolved" && event.approval === approval ? [event.approved] : [],
      ),
    ).toEqual([false])
    // The person's own run gets what they typed last.
    expect(probed.get("use")?.["GOT"]).toBe(second)
  })
})
