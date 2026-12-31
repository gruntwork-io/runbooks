import { beforeEach, describe, expect, it } from "bun:test"
import {
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Predicate,
  Random,
  Redacted,
  Scheduler,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  ONLY_MARKS_DONE,
  BlockId,
  CredentialError,
  CredentialErrorKind,
  defineCredential,
  defineTask,
  endWithExitCode,
  ReachRole,
  type RunEnv,
  TaskCancelled,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { hashOf } from "../domain/files/generated.ts"
import { RecentSessions } from "../domain/system/recentSessions.ts"
import { countSteps } from "../stepCount.ts"
import { tickedItemsIn } from "../document/ticks.ts"
import type { CredentialAction, CredentialStateTag } from "../credential/lifecycle.ts"
import type {
  CredentialEnv,
  Identity,
  ProviderInfo,
  ResolvedSource,
} from "../credential/provider.ts"
import { FileWriteError } from "../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { Trash, TrashError } from "../services/Trash.ts"
import { type EventRow, SessionDatabase, type SessionRow } from "../services/SessionDatabase.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { eventually } from "../test-utils/eventually.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  type TestCipherOptions,
  testCiphertext,
  testPlaintext,
} from "../test-utils/TestSessionCipher.ts"
import {
  type Hold,
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { outputsOnlyPlan, planOf } from "../test-utils/envSessions.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { toyFormSpec, TOY_REGISTRY, ToyField } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask, statusOf } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { SettingsStore } from "./settings.ts"
import {
  type BlockSummary,
  Caller,
  type EventEnvelope,
  type Forbidden,
  type LaunchResult,
  LIMITS,
  type LogPage,
  type OpenResult,
  type ReferenceState,
  type ResumeResult,
  type RunbookUnreadable,
  SessionBusy,
  SessionId,
  SessionName,
  SessionsUnreadable,
  shownSession,
  UnknownSession,
  type SettingsChange,
} from "./protocol.ts"
import {
  MAX_SAVED_FILES_CHARS,
  MAX_SAVED_LOG_CHARS,
  MAX_SAVED_LOG_LINES,
  MAX_SAVED_PAYLOAD_CHARS,
  MAX_SESSION_AGE_MILLIS,
  SAVED_SESSION_VERSION,
  SEQUENCE_RESERVE,
  SessionStore,
} from "./sessionStore.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const sessionName = Schema.decodeSync(SessionName)

const line = (text: string): TaskEvent<string> => ({ _tag: "Log", stream: "stdout", line: text })

const laterRuns = { deployThenHang: 0, deployThenFail: 0 }

const counted = { runs: 0 }

const SCRIPTS: Readonly<Record<string, Stream.Stream<TaskEvent<string>, TaskError>>> = {
  deploy: Stream.make(
    line("deploying"),
    { _tag: "Output", key: "url", value: "https://app" },
    { _tag: "Output", key: "secretToken", value: "tok-SECRET" },
  ),
  half: Stream.make({ _tag: "Output", key: "url", value: "https://half" }),
  noisy: Stream.fromIterable(Array.from({ length: 600 }, (_, n) => line(`line ${n}`))),
  wide: Stream.fromIterable(
    ["a", "b", "c", "d", "e"].map((c) => line(c.repeat(LIMITS.maxLogLineLength))),
  ),
  hang: Stream.never,
  startsThenHangs: Stream.concat(Stream.make(line("starting")), Stream.never),
  counted: Stream.suspend(() => {
    counted.runs++
    return SCRIPTS.deploy!
  }),
  urlAndNames: Stream.make(
    { _tag: "Output", key: "url", value: "https://app" },
    { _tag: "Output", key: "names", value: '["us-east-1", "eu-west-1"]' },
  ),
  tenant: Stream.make({ _tag: "Output", key: "secretTenant", value: "held-tenant-SECRET" }),
  deployThenHang: Stream.suspend(() =>
    laterRuns.deployThenHang++ === 0 ? SCRIPTS.deploy! : Stream.never,
  ),
  deployThenFail: Stream.suspend(() =>
    laterRuns.deployThenFail++ === 0
      ? SCRIPTS.deploy!
      : Stream.fail(new TaskFailed({ message: "the script failed" })),
  ),
  warns: Stream.make({ _tag: "Warning", message: "one service is still starting" }),
  lacksOptional: Stream.make({ _tag: "Warning", message: "no jq", optional: true }),
  exits2: Stream.concat(Stream.make(line("starting")), endWithExitCode(2)),
  writes: Stream.make(
    { _tag: "File", path: "/work/out/main.tf", change: "created" },
    { _tag: "File", path: "/work/out/old.tf", change: "deleted" },
    { _tag: "File", path: "/work/out/main.tf", change: "modified" },
  ),
  writesThenFails: Stream.concat(
    Stream.make({ _tag: "File", path: "/work/out/half.tf", change: "created" } as const),
    Stream.fail(new TaskFailed({ message: "the disk is full" })),
  ),
  writesMany: Stream.fromIterable(
    Array.from({ length: LIMITS.maxRunFiles + 1 }, (_, n): TaskEvent<string> => ({
      _tag: "File",
      path: `/work/out/${n}.txt`,
      change: "created",
    })),
  ),
}

const run = defineTask({
  ...TOY_REGISTRY.Run,
  outputs: (p) =>
    Object.fromEntries(
      (p.outputs ?? []).map((key) => [key, { sensitive: key.startsWith("secret") }]),
    ),
  run: (p) => SCRIPTS[p.command ?? ""] ?? Stream.empty,
})

const echoes = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Echo",
  outputs: () => ({ account: { sensitive: false } }),
  run: (_p, input) =>
    Stream.make({
      _tag: "Output",
      key: "account",
      value: Redacted.value(input.env["CLOUD_ACCOUNT"] ?? Redacted.make("none")),
    } as const),
})

const Found = Schema.Struct({
  count: Schema.FiniteFromString,
  note: Schema.optionalKey(Schema.String),
})

const FINDERS: Readonly<
  Record<string, Stream.Stream<TaskEvent<never, typeof Found.Type>, TaskError>>
> = {
  finds: Stream.make({ _tag: "Findings", findings: { count: 2 } }),
  findsThenFails: Stream.concat(
    Stream.make({ _tag: "Findings", findings: { count: 3 } } as const),
    Stream.fail(new TaskFailed({ message: "a tool is missing" })),
  ),
}

class CheckBroke extends Error {}

const slowCheck = {
  release: Deferred.makeUnsafe<void>(),
  answered: Deferred.makeUnsafe<void>(),
}

const checksAsked: string[] = []

beforeEach(() => {
  laterRuns.deployThenHang = 0
  laterRuns.deployThenFail = 0
  counted.runs = 0
  checksAsked.length = 0
  branchesChecked.length = 0
  branchesRead.length = 0
  slowCheck.release = Deferred.makeUnsafe()
  slowCheck.answered = Deferred.makeUnsafe()
})

const checked = defineTask({
  ...TOY_REGISTRY.Clone,
  name: "Checked",
  run: (_p, input) =>
    Stream.fromEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        yield* Effect.orDie(fs.mkdir(input.paths.target, { recursive: true }))
        return { _tag: "Output", key: "path", value: input.paths.target } as const
      }),
    ),
  checkResumed: (p, { repository }) => {
    if (p.url.endsWith("thrown.git")) throw new CheckBroke()
    return Effect.gen(function* () {
      checksAsked.push(p.url)
      if (p.url.endsWith("broken.git")) return yield* Effect.die(new CheckBroke())
      if (p.url.endsWith("slow.git"))
        return yield* Deferred.await(slowCheck.release).pipe(
          Effect.as(
            Option.some({
              _tag: "Gone",
              notice: { heading: "Gone", message: "It went." },
            } as const),
          ),
          Effect.ensuring(Deferred.succeed(slowCheck.answered, undefined)),
        )
      const fs = yield* FileSystem
      const at = Option.getOrUndefined(repository)?.path
      if (at === undefined) return Option.none()
      if (yield* fs.exists(at))
        return p.url.endsWith("moved.git")
          ? Option.some({
              _tag: "Changed",
              notice: { heading: "This repository is on fix, not main", message: `At ${at}.` },
            } as const)
          : Option.none()
      return Option.some({
        _tag: "Gone",
        notice: { heading: "This block's repository is gone", message: `Nothing is at ${at}.` },
      } as const)
    })
  },
})

const branchesChecked: Array<Option.Option<string>> = []

const branched = defineTask({
  ...checked,
  name: "Branched",
  run: (p, input) =>
    Stream.concat(
      checked.run(p, input),
      Stream.make({ _tag: "CheckedOut", branch: "release/1.2" } as const),
    ),
  checkResumed: (_p, { repository }) =>
    Effect.sync(() => {
      branchesChecked.push(Option.flatMap(repository, (ref) => ref.branch))
      return Option.none()
    }),
})

const branchesRead: Array<Option.Option<string>> = []

const switches = defineTask({
  name: "Switches",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ repository: BlockId, branch: Schema.String }),
  children: { kind: "none" },
  references: { repository: "repository" },
  effects: ["process"],
  outputs: () => ({}),
  run: (p, input) =>
    Stream.concat(
      Stream.fromEffectDrain(Effect.sync(() => branchesRead.push(input.repository.branch))),
      Stream.make({ _tag: "CheckedOut", branch: p.branch } as const),
    ),
  instruction: () => [],
})

const failsOnBranch = defineTask({
  ...switches,
  name: "FailsOnBranch",
  run: (p) =>
    Stream.concat(
      Stream.make({ _tag: "CheckedOut", branch: p.branch } as const),
      Stream.fail(new TaskFailed({ message: "the push was refused" })),
    ),
})

const REGISTRY = {
  ...TOY_REGISTRY,
  Checked: checked,
  Branched: branched,
  Switches: switches,
  FailsOnBranch: failsOnBranch,
  Unlisted: defineTask({
    ...TOY_REGISTRY.Clone,
    name: "Unlisted",
    repository: { path: "target", listed: () => false },
  }),
  Echo: echoes,
  Run: run,
  Script: defineTask({
    ...TOY_REGISTRY.Script,
    outputs: (p) =>
      Object.fromEntries(
        (p.outputs ?? []).map((key) => [key, { sensitive: key.startsWith("secret") }]),
      ),
    run: (p) => SCRIPTS[p.command ?? ""] ?? Stream.empty,
  }),
  Outside: defineCredential({ ...TOY_REGISTRY.CloudLogin, name: "Outside" }),
  Wrap: defineTask({ ...run, name: "Wrap", finishesSession: true }),
  Finds: defineTask({
    ...TOY_REGISTRY.Run,
    name: "Finds",
    findings: Found,
    run: (p) => FINDERS[p.command ?? ""] ?? Stream.empty,
  }),
  Plans: defineTask({
    ...TOY_REGISTRY.Run,
    name: "Plans",
    run: (p, input) =>
      Stream.fromEffectDrain(
        Effect.gen(function* () {
          const dir = input.env["RUNBOOK_PLAN_DIR"]
          if (dir === undefined) return yield* new TaskFailed({ message: "no RUNBOOK_PLAN_DIR" })
          const fs = yield* FileSystem
          for (const unit of p.args ?? []) {
            const at = `${Redacted.value(dir)}/${unit}`
            yield* fs.mkdir(at, { recursive: true })
            yield* fs.writeFile(
              `${at}/tfplan.json`,
              p.command === "outputs"
                ? outputsOnlyPlan(500)
                : planOf(unit, p.command === "big" ? 500 : 1),
            )
          }
          if (p.command === "fails")
            return yield* new TaskFailed({ message: "The script exited 1." })
        }).pipe(Effect.mapError(() => new TaskFailed({ message: "The plan was not written." }))),
      ),
  }),
}

const FINDS_NOTHING = {
  ...REGISTRY,
  Finds: defineTask({ ...TOY_REGISTRY.Run, name: "Finds" }),
}

const FORM = [
  '<Form id="form">',
  "```yaml",
  "- name: region",
  "  type: string",
  "- name: token",
  "  type: string",
  "  sensitive: true",
  "```",
  "</Form>",
].join("\n")
const DEPLOY = '<Run id="deploy" command="deploy" outputs={["url", "secretToken"]} />'
const FORM_AND_DEPLOY = `${FORM}\n\n${DEPLOY}`

interface Machine {
  readonly files: Record<string, string>
  readonly database: MemorySessionDatabase
  readonly fileSystem: Layer.Layer<FileSystem>
}

const machine = (runbook: string, more: Readonly<Record<string, string>> = {}): Machine => {
  const files = { [RUNBOOK]: runbook, ...more }
  return {
    files,
    database: memorySessionDatabase(),
    fileSystem: Layer.succeed(FileSystem, testFileSystem(files, ["/rb"])),
  }
}

const start = <A, E>(
  on: Machine,
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | SettingsStore>,
  {
    cipher = {},
    testClock = false,
    settings = {},
    providers = {},
    calls = [],
    registry = REGISTRY,
    processEnvironment = {},
    trash,
    recents,
  }: {
    cipher?: TestCipherOptions
    testClock?: boolean
    providers?: Readonly<Record<string, () => ScriptedProvider>>
    calls?: ProviderCall[]
    registry?: typeof REGISTRY
    processEnvironment?: Readonly<Record<string, string>>
    trash?: Layer.Layer<Trash>
    settings?: SettingsChange
    recents?: string[]
  } = {},
): Promise<A> =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment,
        }),
      ),
      Effect.provide(testCredentialProviders(providers, calls)),
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database: on.database, cipher })),
      Effect.provide(on.fileSystem),
      Effect.provideService(Caller, { origin: "person" }),
      testClock ? Effect.provide(TestClock.layer()) : (effect) => effect,
      trash === undefined ? (effect) => effect : Effect.provide(trash),
      recents === undefined
        ? (effect) => effect
        : Effect.provideService(RecentSessions, {
            opened: (runbook) => Effect.sync(() => void recents.push(runbook)),
            changed: Effect.sync(() => void recents.push("changed")),
          }),
    ),
  )

// A quit saves its sessions as used a little after the clock, later than a start at once would.
const lastUseIsPast = async (on: Machine): Promise<void> => {
  const last = Math.max(...on.database.sessions().map(({ usedAt }) => usedAt))
  while (Date.now() <= last) await Bun.sleep(1)
}

const open = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const view = result.session
  const { session } = view
  const recording = yield* Effect.forkChild(Stream.runCollect(engine.events({ session })))
  const target = (block: string) => ({ session, block: blockId(block) })
  return {
    view,
    trust: engine.trustSession({ session, hash: view.trust.hash }),
    start: (block: string) => engine.runBlock(target(block)),
    run: (block: string) =>
      Effect.andThen(
        engine.runBlock(target(block)),
        engine.waitForBlock({ ...target(block), timeoutMillis: 5_000 }),
      ),
    set: (block: string, values: Readonly<Record<string, FieldValue>>) =>
      engine.setValues({ ...target(block), values }),
    reset: (block: string) => engine.resetBlock(target(block)),
    mark: (block: string, done: boolean) => engine.markDone({ ...target(block), done }),
    enterPart: (block: string, field: string, key: string, value: string) =>
      engine.setValues({ ...target(block), values: {}, parts: { [field]: [{ key, value }] } }),
    act: (block: string, action: CredentialAction) =>
      engine.actOnCredential({ ...target(block), action }),
    until: (block: string, tag: CredentialStateTag) =>
      engine.events({ session }).pipe(
        Stream.filter(
          ({ event }) =>
            event._tag === "CredentialChanged" && event.block === block && event.state._tag === tag,
        ),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () => Effect.die(new Error(`${block} did not move to ${tag}`)),
        }),
        Effect.flatMap(({ event }) =>
          event._tag === "CredentialChanged" ? Effect.succeed(event.state) : Effect.die(event),
        ),
      ),
    task: (block: string) =>
      Effect.map(engine.getBlock({ ...target(block), logLimit: 1_000 }), asTask),
    form: (block: string) => Effect.map(engine.getBlock(target(block)), asForm),
    credential: (block: string) => Effect.map(engine.getBlock(target(block)), asCredential),
    status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
    close: Effect.andThen(
      engine.closeSession({ session }),
      Effect.map(Fiber.join(recording), (events): ReadonlyArray<EventEnvelope> => events),
    ),
  }
})

const fillAndDeploy = Effect.gen(function* () {
  const rb = yield* open
  yield* rb.trust
  yield* rb.set("form", { region: "eu-west-1", token: "form-SECRET" })
  yield* rb.run("form")
  yield* rb.run("deploy")
  return rb.view.session
})

const valuesOf = (
  fields: ReadonlyArray<{ readonly name: string; readonly value?: unknown }> = [],
) => Object.fromEntries(fields.map((field) => [field.name, field.value]))

const UNTRUSTED = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] } as const

const inClear = (database: MemorySessionDatabase, text: string) =>
  database.events().some((row) => new TextDecoder("latin1").decode(row.payload).includes(text))

const warned = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const warnings: string[] = []
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn")
        warnings.push(Array.isArray(message) ? message.join(" ") : String(message))
    })
    return program.pipe(
      Effect.map((result) => ({ result, warnings })),
      Effect.provide(Logger.layer([logger])),
    )
  })

describe("resuming a session", () => {
  it("finds the values, runs and trust a person left, with no secret in clear on disk, and the runs again at the start after", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const first = await start(on, fillAndDeploy)
    for (const text of ["form-SECRET", "tok-SECRET", "eu-west-1", "deploying"])
      expect(inClear(on.database, text)).toBe(false)

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const form = yield* rb.form("form")
        const deploy = yield* rb.task("deploy")
        return { view: rb.view, form, deploy, events: yield* rb.close }
      }),
    )
    expect(resumed.view.session).toBe(first)
    expect(resumed.view.trust.trusted).toBe(true)
    expect(resumed.view.resumed?.problems).toEqual([])
    expect(valuesOf(resumed.form.fields)).toEqual({
      region: { _tag: "Shown", value: "eu-west-1" },
      token: { _tag: "Hidden" },
    })
    expect(resumed.form.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(resumed.deploy.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(resumed.deploy.outputs).toEqual({
      url: { _tag: "Shown", value: "https://app" },
      secretToken: { _tag: "Hidden" },
    })
    expect(resumed.deploy.log).toMatchObject({
      offset: 0,
      total: 1,
      lines: [{ stream: "stdout", text: "deploying" }],
    })
    const deployEvents = resumed.events.flatMap(({ event }) =>
      "block" in event && event.block === "deploy" ? [event._tag] : [],
    )
    expect(deployEvents).toEqual(
      expect.arrayContaining(["LogLines", "OutputsPublished", "BlockStatusChanged"]),
    )
    const later = await start(
      on,
      Effect.flatMap(open, (rb) => rb.task("deploy")),
    )
    expect(later.status).toEqual(resumed.deploy.status)
    expect(later.outputs).toEqual(resumed.deploy.outputs)
    expect(later.log?.lines).toEqual(resumed.deploy.log?.lines)
  })

  it("keeps a form's Submit across a reload that adds a second block of its id", async () => {
    const formOf = (field: string) =>
      ['<Form id="form">', "```yaml", `- name: ${field}`, "  type: string", "```", "</Form>"].join(
        "\n",
      )
    const on = machine(`${formOf("region")}\n\n${DEPLOY}`)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        on.files[RUNBOOK] = [formOf("region"), formOf("zone"), DEPLOY].join("\n\n")
        expect(yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")).toEqual({
          _tag: "Reloaded",
        })
        expect(yield* rb.status("form")).toEqual({ _tag: "Done", outcome: "success" })
        yield* rb.close
      }),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        return yield* rb.status("form")
      }),
    )
    expect(resumed).toEqual({ _tag: "Done", outcome: "success" })
  })

  it("says when the session was last used before it was opened, also once a step ran again", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    await lastUseIsPast(on)
    const [last] = on.database.sessions()
    await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        expect(rb.view.resumed?.lastUsed.epochMilliseconds).toBe(last?.usedAt)
        yield* rb.run("deploy")
        const { resumed } = yield* engine.getSession({ session: rb.view.session })
        expect(resumed).toEqual(rb.view.resumed)
      }),
    )
  })

  it("saves no value a block's env gave its process, only the outputs it read", async () => {
    const on = machine(
      `${DEPLOY}\n\n<Run id="use" command="use" env={{ AUTH: "Bearer {{ .outputs.deploy.secretToken }}", URL: "{{ .outputs.deploy.url }}/x" }} />`,
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("deploy")
        expect(statusOf((yield* rb.run("use")).block)).toEqual({ _tag: "Done", outcome: "success" })
      }),
    )
    const saved = on.database
      .events()
      .map(({ payload }) => Option.getOrThrow(testPlaintext(payload)))
    expect(saved.some((payload) => payload.includes("tok-SECRET"))).toBe(true)
    expect(saved.some((payload) => payload.includes("Bearer"))).toBe(false)
    expect(saved.some((payload) => payload.includes("https://app/x"))).toBe(false)
  })

  it("brings back a value entered in place of a part of a field's template, and what the field comes to with it", async () => {
    const on = machine(
      [
        '<Form id="form">',
        "```yaml",
        "- name: region",
        "  type: string",
        "  default: us",
        "- name: bucket",
        "  type: string",
        '  default: "{{ .region }}-{{ .outputs.deploy.url }}-state"',
        "```",
        "</Form>",
        "",
        DEPLOY,
      ].join("\n"),
    )
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const engine = yield* Engine
        yield* rb.trust
        yield* rb.run("deploy")
        const set = yield* engine.setValues({
          session: rb.view.session,
          block: blockId("form"),
          values: {},
          parts: { bucket: [{ key: "outputs.deploy.url", value: "logs" }] },
        })
        return { set, form: yield* rb.form("form") }
      }),
    )
    expect(first.set.rejected).toEqual({})
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return yield* rb.form("form")
      }),
    )
    for (const form of [first.form, resumed]) {
      const bucket = form.fields?.find((field) => field.name === "bucket")
      expect(bucket?.resolvedValue).toEqual({ _tag: "Shown", value: "us-logs-state" })
      expect(bucket?.unresolved).toEqual([])
      expect(bucket?.parts?.[0]?.value[2]).toEqual({
        _tag: "Part",
        key: "outputs.deploy.url",
        label: "deploy.url",
        written: "{{ .outputs.deploy.url }}",
        sensitive: false,
        state: { _tag: "Entered", value: { _tag: "Shown", value: "logs" } },
      })
    }
  })

  it("holds a value entered in place of a part that reads a secret as one, in the view, events, a run's env and the saved session", async () => {
    const on = machine(
      [
        '<Form id="form">',
        "```yaml",
        "- name: Token",
        "  type: string",
        "  sensitive: true",
        "- name: Url",
        "  type: string",
        '  default: "https://x/{{ .Token }}"',
        "- name: Out",
        "  type: string",
        '  default: "{{ .outputs.deploy.url }}/x"',
        "```",
        "</Form>",
        "",
        '<Run id="use" inputsId="form" command="use" env={{ URL: "{{ .inputs.Url }}", OUT: "{{ .inputs.Out }}" }} />',
        "",
        DEPLOY,
      ].join("\n"),
    )
    const TYPED = "TYPED-SECRET-5678"
    const OVER_WAITING = "OVER-WAITING-1234"
    const registry = {
      ...REGISTRY,
      Run: defineTask({
        ...run,
        scripts: {
          sources: (p) =>
            p.command === undefined ? ONLY_MARKS_DONE : [{ _tag: "Prop", prop: "command" }],
          language: () => "bash",
        },
      }),
    }
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const engine = yield* Engine
        yield* rb.trust
        yield* rb.set("form", { Token: "tok-VALUE" })
        const set = yield* engine.setValues({
          session: rb.view.session,
          block: blockId("form"),
          values: {},
          parts: {
            Url: [{ key: "inputs.Token", value: TYPED }],
            Out: [{ key: "outputs.deploy.url", value: OVER_WAITING }],
          },
        })
        yield* rb.run("form")
        const form = yield* rb.form("form")
        const { shown } = yield* engine.getSession({ session: rb.view.session })
        return { set, form, use: shown.find((view) => view.index === 1), events: yield* rb.close }
      }),
      { registry },
    )
    expect(first.set.rejected).toEqual({})
    const hidden = { _tag: "Hidden" } as const
    const entered = (form: typeof first.form, name: string) =>
      form.fields?.find((field) => field.name === name)
    for (const name of ["Url", "Out"]) {
      expect(entered(first.form, name)?.resolvedValue).toEqual(hidden)
      expect(entered(first.form, name)?.parts?.[0]?.value).toContainEqual(
        expect.objectContaining({ sensitive: true, state: { _tag: "Entered", value: hidden } }),
      )
    }
    expect(first.use?.nextRun?.env).toEqual([
      {
        name: "URL",
        parts: [{ _tag: "Reference", source: { _tag: "Input", path: ["Url"] }, state: hidden }],
      },
      {
        name: "OUT",
        parts: [{ _tag: "Reference", source: { _tag: "Input", path: ["Out"] }, state: hidden }],
      },
    ])
    const told = JSON.stringify([first.form, first.use, first.events])
    expect(told).not.toContain(TYPED)
    expect(told).not.toContain(OVER_WAITING)
    expect(first.events.some(({ event }) => event._tag === "FieldsChanged")).toBe(true)
    expect(inClear(on.database, TYPED)).toBe(false)
    const saved = on.database
      .events()
      .map(({ payload }) => Option.getOrThrow(testPlaintext(payload)))
    expect(saved.some((payload) => payload.includes(TYPED))).toBe(true)

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const before = yield* rb.form("form")
        yield* rb.run("deploy")
        return { before, after: yield* rb.form("form") }
      }),
      { registry },
    )
    expect(entered(resumed.before, "Url")?.resolvedValue).toEqual(hidden)
    expect(entered(resumed.before, "Out")?.resolvedValue).toEqual(hidden)
    expect(JSON.stringify(resumed.before)).not.toContain(TYPED)
    expect(entered(resumed.after, "Url")?.resolvedValue).toEqual(hidden)
    expect(entered(resumed.after, "Out")?.resolvedValue).toEqual({
      _tag: "Shown",
      value: `${OVER_WAITING}/x`,
    })
  })

  it("holds one entered in place of a part whose secret holds nothing as one: another form's sensitive field, an output its block declares sensitive", async () => {
    const on = machine(
      [
        '<Form id="keys">',
        "```yaml",
        "- name: Key",
        "  type: string",
        "  sensitive: true",
        '  default: "{{ .outputs.half.secretToken }}"',
        "```",
        "</Form>",
        "",
        '<Form id="form" inputsId="keys">',
        "```yaml",
        "- name: Other",
        "  type: string",
        '  default: "https://x/{{ .Key }}"',
        "- name: Out",
        "  type: string",
        '  default: "{{ .outputs.half.secretToken }}-x"',
        "```",
        "</Form>",
        "",
        '<Run id="half" command="half" outputs={["url", "secretToken"]} />',
      ].join("\n"),
    )
    const TYPED = "TYPED-SECRET-5678"
    const form = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const engine = yield* Engine
        yield* rb.trust
        yield* rb.run("half")
        const set = yield* engine.setValues({
          session: rb.view.session,
          block: blockId("form"),
          values: {},
          parts: {
            Other: [{ key: "inputs.Key", value: TYPED }],
            Out: [{ key: "outputs.half.secretToken", value: TYPED }],
          },
        })
        expect(set.rejected).toEqual({})
        return yield* rb.form("form")
      }),
    )
    for (const name of ["Other", "Out"])
      expect(form.fields?.find((field) => field.name === name)?.resolvedValue).toEqual({
        _tag: "Hidden",
      })
    expect(JSON.stringify(form)).not.toContain(TYPED)
  })

  it("brings a session never trusted back untrusted, with its values", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(
      on,
      Effect.flatMap(open, (rb) => rb.set("form", { region: "eu-west-1" })),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, form: yield* rb.form("form"), deploy: yield* rb.task("deploy") }
      }),
    )
    expect(resumed.view.trust.trusted).toBe(false)
    expect(valuesOf(resumed.form.fields).region).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(resumed.deploy.status).toEqual(UNTRUSTED)
  })

  it("brings a changed runbook back untrusted, with its values and without its runs, and runs nothing until trusted", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    on.files[RUNBOOK] = `${FORM_AND_DEPLOY}\n\n<Note>Changed.</Note>`

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const before = {
          form: yield* rb.form("form"),
          deploy: yield* rb.status("deploy"),
          refused: yield* rb.start("deploy"),
        }
        yield* rb.trust
        return { view: rb.view, before, after: statusOf((yield* rb.run("deploy")).block) }
      }),
    )
    expect(resumed.view.trust.trusted).toBe(false)
    expect(resumed.view.resumed?.problems).toEqual([
      { _tag: "RunbookChanged", blocks: [blockId("form"), blockId("deploy")] },
    ])
    expect(valuesOf(resumed.before.form.fields).region).toEqual({
      _tag: "Shown",
      value: "eu-west-1",
    })
    expect(resumed.before.deploy).toEqual(UNTRUSTED)
    expect(resumed.before.refused).toEqual({ _tag: "Refused", reason: UNTRUSTED })
    expect(resumed.after).toEqual({ _tag: "Done", outcome: "success" })
  })

  it("does not open a saved session whose runbook now has a long name, says why, and keeps it", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const first = await start(on, fillAndDeploy)
    on.files[RUNBOOK] = `${FORM_AND_DEPLOY}\n\n<Run id="${"n".repeat(101)}" />`

    const after = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        return {
          opened: yield* engine.openSession({ path: RUNBOOK }),
          resumed: yield* engine.resumeSession({ session: first }),
          saved: (yield* engine.listSavedSessions({})).sessions.map(({ session }) => session),
          mended: yield* Effect.suspend(() => {
            on.files[RUNBOOK] = FORM_AND_DEPLOY
            return engine.resumeSession({ session: first })
          }),
        }
      }),
    )
    const refused = {
      _tag: "Invalid",
      errors: [
        {
          code: "nameTooLong",
          message: `the id "${"n".repeat(60)}…" of <Run> is 101 characters long, and can have at most 100.`,
        },
      ],
    } as const
    expect(after.opened).toMatchObject(refused)
    expect(after.resumed).toMatchObject(refused)
    expect(after.saved).toEqual([first])
    expect(after.mended._tag).toBe("Opened")
    expect(on.database.sessions()).toHaveLength(1)
  })

  it("brings back a chooser's block that changed variant as its new one, and the one that kept its variant with its values", async () => {
    const asked = '<Ask id="where" question="Region?" answers={["region"]} />'
    const on = machine(`${asked}\n\n<Ask id="zone" question="Zone?" answers={["zone"]} />`)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("where", { region: "eu-west-1" })
        yield* rb.set("zone", { zone: "a" })
        yield* rb.run("where")
        yield* rb.run("zone")
        yield* rb.close
      }),
    )
    on.files[RUNBOOK] =
      `<Ask id="where" question="Region?" />\n\n<Ask id="zone" question="Zone?" answers={["zone"]} />`
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const where = (yield* (yield* Engine).getDocument({ session: rb.view.session })).blocks[0]
        return {
          where: where?._tag === "Configured" ? where.class : where?._tag,
          zone: valuesOf((yield* rb.form("zone")).fields),
        }
      }),
    )
    expect(resumed).toEqual({ where: "display", zone: { zone: { _tag: "Shown", value: "a" } } })
  })

  it("drops the run of a block whose script changed, and the session's trust; the other blocks keep theirs", async () => {
    const on = machine(
      `<Run id="deploy" command="deploy" path="deploy.sh" />\n\n<Run id="check" command="deploy" />`,
      { "/rb/deploy.sh": "echo 1" },
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.run("check")
      }),
    )
    on.files["/rb/deploy.sh"] = "echo 2"
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return {
          view: rb.view,
          deploy: yield* rb.status("deploy"),
          check: yield* rb.status("check"),
        }
      }),
    )
    expect(resumed.view.trust.trusted).toBe(false)
    expect(resumed.view.resumed?.problems).toEqual([
      { _tag: "RunbookChanged", blocks: [blockId("deploy")] },
    ])
    expect(resumed.deploy).toEqual(UNTRUSTED)
    expect(resumed.check).toEqual({ _tag: "Done", outcome: "success" })
  })

  it("keeps the values of a session an older version saved and drops its runs", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    for (const row of on.database.events()) on.database.put({ ...row, version: 0 })

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, form: yield* rb.form("form"), deploy: yield* rb.task("deploy") }
      }),
    )
    expect(resumed.view.resumed?.problems).toEqual([
      { _tag: "OlderVersion", version: 0, blocks: [blockId("form"), blockId("deploy")] },
    ])
    expect(resumed.view.trust.trusted).toBe(true)
    expect(valuesOf(resumed.form.fields).region).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(resumed.form.status).toEqual({ _tag: "Idle" })
    expect(resumed.deploy.status).toEqual({ _tag: "Idle" })
    expect(on.database.events().map(({ block, kind, version }) => [block, kind, version])).toEqual([
      ["form", "values", SAVED_SESSION_VERSION],
      ["", "overview", SAVED_SESSION_VERSION],
    ])
  })

  it("says an older version saved the runs of a session saved before log lines had a time, not that they could not be decrypted", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    let untimed = 0
    for (const row of on.database.events()) {
      if (row.kind !== "run") continue
      const json = Option.getOrThrow(testPlaintext(row.payload))
      const without = json.replace(/,"at":"[^"]*"/g, "")
      if (without !== json) untimed++
      on.database.put({ ...row, version: 1, payload: testCiphertext(without) })
    }
    expect(untimed).toBe(1)

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, form: yield* rb.form("form"), deploy: yield* rb.task("deploy") }
      }),
    )
    expect(resumed.view.resumed?.problems).toEqual([
      { _tag: "OlderVersion", version: 1, blocks: [blockId("form"), blockId("deploy")] },
    ])
    expect(valuesOf(resumed.form.fields).region).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(resumed.form.status).toEqual({ _tag: "Idle" })
    expect(resumed.deploy.status).toEqual({ _tag: "Idle" })
  })

  it("reads the elements an earlier version saved as text by their types, and shows the error of one that doesn't fit", async () => {
    const on = machine(
      [
        '<Form id="databases">',
        "```yaml",
        "- { name: region, type: string }",
        "- { name: entries, type: map, schema: { protected: bool, port: int } }",
        "```",
        "</Form>",
        '<Form id="network">',
        "```yaml",
        "- { name: zone, type: string }",
        "- { name: ports, type: list, items: { _tag: Tuple, schema: { '0': int, '1': int } } }",
        "```",
        "</Form>",
        '<Run id="deploy" command="deploy" inputsId="databases" env={{ PROTECTED: "{{ .inputs.entries.prod.protected }}" }} />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("databases", {
          region: "eu-west-1",
          entries: { prod: { protected: false, port: 443 } },
        })
        yield* rb.set("network", { zone: "a", ports: [80, 8080] })
        for (const block of ["databases", "network", "deploy"]) yield* rb.run(block)
        yield* rb.close
      }),
    )
    const savedAsText = [
      ['{"protected":false,"port":443}', '{"protected":"false","port":"443"}'],
      ["[80,8080]", '["80","web"]'],
    ] as const
    for (const [typed, text] of savedAsText) {
      const holding = on.database.events().flatMap((row) => {
        const json = Option.getOrThrow(testPlaintext(row.payload))
        return json.includes(typed) ? [{ row, json }] : []
      })
      expect(holding).toHaveLength(1)
      for (const { row, json } of holding)
        on.database.put({ ...row, payload: testCiphertext(json.replace(typed, text)) })
    }

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return {
          problems: rb.view.resumed?.problems,
          databases: yield* rb.form("databases"),
          network: yield* rb.form("network"),
          deploy: yield* rb.task("deploy"),
        }
      }),
    )
    const done = { _tag: "Done", outcome: "success" } as const
    expect(resumed.problems).toEqual([])
    expect(valuesOf(resumed.databases.fields)).toEqual({
      region: { _tag: "Shown", value: "eu-west-1" },
      entries: { _tag: "Shown", value: { prod: { protected: false, port: 443 } } },
    })
    expect(valuesOf(resumed.network.fields)).toEqual({
      zone: { _tag: "Shown", value: "a" },
      ports: { _tag: "Shown", value: [80, "web"] },
    })
    expect(resumed.network.fields?.map(({ error }) => error)).toEqual([
      undefined,
      'Expected a whole number for element 2 of "Ports".',
    ])
    expect(resumed.network.status).toEqual({ _tag: "NeedsInput", fields: ["ports"] })
    expect([resumed.databases.status, resumed.deploy.status]).toEqual([done, done])
    expect(resumed.deploy.canRun).toEqual({ _tag: "Ready" })
  })

  it("opens a session a newer version saved with nothing of it taken back", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    for (const row of on.database.events())
      on.database.put({ ...row, version: SAVED_SESSION_VERSION + 1, payload: Uint8Array.of(7) })

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, form: yield* rb.form("form"), deploy: yield* rb.task("deploy") }
      }),
    )
    expect(resumed.view.resumed?.problems).toEqual([
      {
        _tag: "NewerVersion",
        version: SAVED_SESSION_VERSION + 1,
        blocks: [blockId("form"), blockId("deploy")],
      },
    ])
    expect(resumed.view.trust.trusted).toBe(true)
    expect(valuesOf(resumed.form.fields)).toEqual({})
    expect(resumed.deploy.status).toEqual({ _tag: "Idle" })
  })

  it("leaves unread what the system's key no longer opens", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, form: yield* rb.form("form") }
      }),
      { cipher: { key: 2 } },
    )
    expect(resumed.view.resumed?.problems).toEqual([
      { _tag: "Unreadable", blocks: [blockId("form"), blockId("deploy")] },
    ])
    expect(valuesOf(resumed.form.fields)).toEqual({})
  })

  it("saves only the session's row where the system cannot encrypt, and brings back its trust", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const unencrypted = { cipher: { available: false } }
    await start(on, fillAndDeploy, unencrypted)
    expect(on.database.events().map(({ block, kind }) => [block, kind])).toEqual([["", "unsaved"]])
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, form: yield* rb.form("form") }
      }),
      unencrypted,
    )
    expect(resumed.view.trust.trusted).toBe(true)
    expect(resumed.view.resumed?.problems).toEqual([])
    expect(valuesOf(resumed.form.fields)).toEqual({})
  })

  it(`saves a run's log as its last ${MAX_SAVED_LOG_LINES} lines and ${MAX_SAVED_LOG_CHARS} characters`, async () => {
    const on = machine('<Run id="noisy" command="noisy" />\n\n<Run id="wide" command="wide" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("noisy")
        yield* rb.run("wide")
      }),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { noisy: (yield* rb.task("noisy")).log, wide: (yield* rb.task("wide")).log }
      }),
    )
    expect(resumed.noisy?.offset).toBe(600 - MAX_SAVED_LOG_LINES)
    expect(resumed.noisy?.total).toBe(600)
    expect(resumed.noisy?.lines.map(({ text }) => text)).toEqual(
      Array.from(
        { length: MAX_SAVED_LOG_LINES },
        (_, n) => `line ${n + 600 - MAX_SAVED_LOG_LINES}`,
      ),
    )
    expect(resumed.wide).toEqual({
      run: expect.any(String),
      offset: 1,
      total: 5,
      lines: ["b", "c", "d", "e"].map((c) => ({
        stream: "stdout",
        text: c.repeat(LIMITS.maxLogLineLength),
        at: expect.anything(),
      })),
    })
  })

  it("brings back a run the app closed on as cancelled, with its log, and one it stopped on without closing as failed", async () => {
    const on = machine('<Run id="hang" command="startsThenHangs" />')
    const linesOf = ({ log }: { readonly log?: LogPage | undefined }) =>
      log?.lines.map(({ text }) => text) ?? []
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.start("hang")
        yield* eventually(rb.task("hang"), (hang) => linesOf(hang).length > 0)
      }),
    )
    const cutOff = await start(
      on,
      Effect.flatMap(open, (rb) => rb.task("hang")),
    )
    expect(cutOff.status).toEqual({ _tag: "Failed", error: new TaskCancelled({}) })
    expect(linesOf(cutOff)).toEqual(["starting"])
    const statusNow = Effect.flatMap(open, (rb) => rb.status("hang"))

    const saved = on.database.events().find((row) => row.kind === "run")
    if (saved === undefined) throw new Error("The run was not saved.")
    on.database.put({ ...saved, payload: testCiphertext('{"_tag":"Running"}') })
    expect(await start(on, statusNow)).toEqual({
      _tag: "Failed",
      error: new TaskFailed({ message: "Runbooks quit unexpectedly before the run ended." }),
    })
  })

  it("brings back what each run found, a failed one's too, and none its block no longer reads", async () => {
    const on = machine(
      '<Finds id="ok" command="finds" />\n\n<Finds id="bad" command="findsThenFails" />',
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("ok")
        yield* rb.run("bad")
      }),
    )
    const both = Effect.flatMap(open, (rb) => Effect.all([rb.task("ok"), rb.task("bad")]))
    const [ok, bad] = await start(on, both)
    expect(ok.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(ok.findings).toEqual({ count: "2" })
    expect(bad.status).toEqual({
      _tag: "Failed",
      error: new TaskFailed({ message: "a tool is missing" }),
    })
    expect(bad.findings).toEqual({ count: "3" })

    const saved = on.database.events().find((row) => row.block === "ok" && row.kind === "run")
    if (saved === undefined) throw new Error("The run was not saved.")
    const payload = Option.getOrThrow(testPlaintext(saved.payload))
    expect(payload).toContain('"findings":{"count":"2"}')
    on.database.put({
      ...saved,
      payload: testCiphertext(
        payload.replace('"findings":{"count":"2"}', '"findings":{"count":2}'),
      ),
    })
    const [changed] = await start(on, both)
    expect(changed.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(changed.findings).toBeUndefined()
  })

  it("brings back what a run found as a run's are kept: encoded again, none over the limit, and none for a block that finds nothing now", async () => {
    const on = machine(
      '<Finds id="small" command="finds" />\n\n<Finds id="large" command="finds" />',
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("small")
        yield* rb.run("large")
      }),
    )
    const rewrite = (block: string, findings: string) => {
      const saved = on.database.events().find((row) => row.block === block && row.kind === "run")
      if (saved === undefined) throw new Error(`${block}'s run was not saved.`)
      const payload = Option.getOrThrow(testPlaintext(saved.payload))
      on.database.put({
        ...saved,
        payload: testCiphertext(payload.replace('"findings":{"count":"2"}', findings)),
      })
    }
    rewrite("small", '"findings":{"count":"02"}')
    rewrite("large", `"findings":{"count":"2","note":"${"x".repeat(LIMITS.maxFindingsChars)}"}`)
    const both = Effect.flatMap(open, (rb) => Effect.all([rb.task("small"), rb.task("large")]))
    const [small, large] = await start(on, both)
    expect(small.findings).toEqual({ count: "2" })
    expect(large.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(large.findings).toBeUndefined()

    const [later] = await start(on, both, { registry: FINDS_NOTHING })
    expect(later.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(later.findings).toBeUndefined()
  })

  it("brings back the files each run touched, a failed one's too, and that a run touched more than it lists", async () => {
    const on = machine(
      [
        '<Run id="writes" command="writes" />',
        '<Run id="fails" command="writesThenFails" />',
        '<Run id="many" command="writesMany" />',
        '<Run id="none" command="deploy" />',
      ].join("\n\n"),
    )
    const ids = ["writes", "fails", "many", "none"]
    const before = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        for (const id of ids) yield* rb.run(id)
        return yield* Effect.all(ids.map((id) => rb.task(id)))
      }),
    )
    const views = Effect.flatMap(open, (rb) => Effect.all(ids.map((id) => rb.task(id))))
    const [writes, fails, many, none] = await start(on, views)
    expect(writes?.files).toEqual([
      { path: "/work/out/main.tf", change: "modified" },
      { path: "/work/out/old.tf", change: "deleted" },
    ])
    expect(writes?.filesTruncated).toBeUndefined()
    expect(fails?.status._tag).toBe("Failed")
    expect(fails?.files).toEqual([{ path: "/work/out/half.tf", change: "created" }])
    expect(none?.files).toBeUndefined()
    expect(none?.filesTruncated).toBeUndefined()
    expect([writes, fails, none].map((view) => [view?.files, view?.filesTruncated])).toEqual(
      [before[0], before[1], before[3]].map((view) => [view?.files, view?.filesTruncated]),
    )
    const listed = before[2]?.files ?? []
    expect(listed).toHaveLength(LIMITS.maxRunFiles)
    const kept = many?.files ?? []
    const saved = (file: unknown) => JSON.stringify(file).length + 1
    const chars = kept.reduce((total, file) => total + saved(file), 0)
    expect(chars).toBeLessThanOrEqual(MAX_SAVED_FILES_CHARS)
    expect(chars + saved(listed[kept.length])).toBeGreaterThan(MAX_SAVED_FILES_CHARS)
    expect(kept).toEqual(listed.slice(0, kept.length))
    expect(many?.filesTruncated).toBe(true)
  })

  it("saves no ownership for a run that renders nothing, though it lists the files it wrote", async () => {
    const on = machine('<Run id="build" command="writes" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("build")
        yield* settle
      }),
    )
    await start(on, Effect.andThen(open, settle))
    expect(on.database.events().map(({ kind }) => kind)).toEqual(["overview", "run"])
  })

  it("brings back which generated files the person reviewed, so one changed since shows its lines", async () => {
    const on = machine(DEPLOY)
    const generated = Effect.gen(function* () {
      const rb = yield* open
      const engine = yield* Engine
      return { engine, session: rb.view.session }
    })
    const folder = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) =>
        Effect.map(engine.getGeneratedFiles({ session }), (read) => read.folder),
      ),
    )
    const write = (path: string, text: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem
          yield* fs.mkdir(folder, { recursive: true })
          yield* fs.writeFile(`${folder}/${path}`, text)
        }).pipe(Effect.provide(on.fileSystem)),
      )
    await write("main.tf", "a\nb-SECRET\n")
    await write("vpc.tf", "module\n")
    await start(
      on,
      Effect.gen(function* () {
        const { engine, session } = yield* generated
        yield* engine.getGeneratedFiles({ session })
        yield* engine.reviewGeneratedFiles({
          session,
          files: [{ path: "main.tf", hash: hashOf("a\nb-SECRET\n") }],
        })
      }),
    )
    expect(inClear(on.database, "SECRET")).toBe(false)
    await write("main.tf", "a\nc\n")
    const resumed = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) => engine.getGeneratedFiles({ session })),
    )
    expect(resumed.files.map(({ path, review }) => [path, review])).toEqual([
      [
        "main.tf",
        {
          _tag: "Modified",
          lines: { additions: 1, deletions: 1, changed: [{ from: 2, to: 2 }], removedBefore: [] },
        },
      ],
      ["vpc.tf", { _tag: "Added" }],
    ])
  })

  it("forgets a reviewed generated file once it is gone, so it is new again in a resumed session", async () => {
    const on = machine(DEPLOY)
    const generated = Effect.gen(function* () {
      const rb = yield* open
      const engine = yield* Engine
      return { engine, session: rb.view.session }
    })
    const folder = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) =>
        Effect.map(engine.getGeneratedFiles({ session }), (read) => read.folder),
      ),
    )
    const onDisk = (change: (fs: FileSystemShape) => Effect.Effect<void, unknown>) =>
      Effect.runPromise(Effect.flatMap(FileSystem, change).pipe(Effect.provide(on.fileSystem)))
    await onDisk((fs) =>
      Effect.andThen(
        fs.mkdir(folder, { recursive: true }),
        fs.writeFile(`${folder}/main.tf`, "a\n"),
      ),
    )
    await start(
      on,
      Effect.gen(function* () {
        const { engine, session } = yield* generated
        yield* engine.getGeneratedFiles({ session })
        yield* engine.reviewGeneratedFiles({
          session,
          files: [{ path: "main.tf", hash: hashOf("a\n") }],
        })
        yield* Effect.promise(() => onDisk((fs) => fs.rm(`${folder}/main.tf`)))
        yield* engine.getGeneratedFiles({ session })
      }),
    )
    await onDisk((fs) => fs.writeFile(`${folder}/main.tf`, "a\n"))
    const resumed = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) => engine.getGeneratedFiles({ session })),
    )
    expect(resumed.files.map(({ path, review }) => [path, review])).toEqual([
      ["main.tf", { _tag: "Added" }],
    ])
  })

  it("saves reviews one at a time, so twenty at once are all kept though encrypting is slow", async () => {
    const on = machine(DEPLOY)
    const generated = Effect.gen(function* () {
      const rb = yield* open
      const engine = yield* Engine
      return { engine, session: rb.view.session }
    })
    const folder = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) =>
        Effect.map(engine.getGeneratedFiles({ session }), (read) => read.folder),
      ),
    )
    const paths = Array.from({ length: 20 }, (_, n) => `f${String(n).padStart(2, "0")}.tf`)
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        yield* fs.mkdir(folder, { recursive: true })
        for (const path of paths) yield* fs.writeFile(`${folder}/${path}`, path)
      }).pipe(Effect.provide(on.fileSystem)),
    )
    // The fewer files a review names, the longer encrypting it takes: overlapped saves end with an earlier one.
    const slow = (plaintext: string) => 4 * (25 - (plaintext.match(/"path"/g)?.length ?? 0))
    await start(
      on,
      Effect.gen(function* () {
        const { engine, session } = yield* generated
        yield* engine.getGeneratedFiles({ session })
        yield* Effect.all(
          paths.map((path) =>
            engine.reviewGeneratedFiles({ session, files: [{ path, hash: hashOf(path) }] }),
          ),
          { concurrency: "unbounded", discard: true },
        )
      }),
      { cipher: { yields: slow } },
    )
    const resumed = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) => engine.getGeneratedFiles({ session })),
    )
    expect(
      resumed.files.filter(({ review }) => review !== undefined).map(({ path }) => path),
    ).toEqual([])
    expect(resumed.files).toHaveLength(20)
  })

  it("saves a read that forgets a gone file after a review saving at once, so the file stays forgotten", async () => {
    const on = machine(DEPLOY)
    const generated = Effect.gen(function* () {
      const rb = yield* open
      const engine = yield* Engine
      return { engine, session: rb.view.session }
    })
    const folder = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) =>
        Effect.map(engine.getGeneratedFiles({ session }), (read) => read.folder),
      ),
    )
    const onDisk = (change: (fs: FileSystemShape) => Effect.Effect<void, unknown>) =>
      Effect.runPromise(Effect.flatMap(FileSystem, change).pipe(Effect.provide(on.fileSystem)))
    await onDisk((fs) =>
      Effect.andThen(
        fs.mkdir(folder, { recursive: true }),
        Effect.andThen(
          fs.writeFile(`${folder}/a.tf`, "a"),
          fs.writeFile(`${folder}/gone.tf`, "gone"),
        ),
      ),
    )
    // The more files a review names, the longer encrypting it takes: one saving as the read forgets would end last.
    const slow = (plaintext: string) => 20 * (plaintext.match(/"path"/g)?.length ?? 0)
    await start(
      on,
      Effect.gen(function* () {
        const { engine, session } = yield* generated
        yield* engine.getGeneratedFiles({ session })
        yield* engine.reviewGeneratedFiles({
          session,
          files: [{ path: "gone.tf", hash: hashOf("gone") }],
        })
        yield* Effect.promise(() => onDisk((fs) => fs.rm(`${folder}/gone.tf`)))
        yield* Effect.all(
          [
            engine.reviewGeneratedFiles({ session, files: [{ path: "a.tf", hash: hashOf("a") }] }),
            engine.getGeneratedFiles({ session }),
          ],
          { concurrency: "unbounded", discard: true },
        )
      }),
      { cipher: { yields: slow } },
    )
    await onDisk((fs) => fs.writeFile(`${folder}/gone.tf`, "gone"))
    const resumed = await start(
      on,
      Effect.flatMap(generated, ({ engine, session }) => engine.getGeneratedFiles({ session })),
    )
    expect(resumed.files.map(({ path, review }) => [path, review])).toEqual([
      ["a.tf", undefined],
      ["gone.tf", { _tag: "Added" }],
    ])
  })

  it("shows and hides each block as it did, from the runs and outputs it brings back", async () => {
    const on = machine(
      [
        DEPLOY,
        '<Run id="after-deploy" command="none" showWhenBlock={{ id: "deploy", status: "success" }} />',
        '<Run id="after-warning" command="none" showWhenBlock={{ id: "deploy", status: "warn" }} />',
        '<When of="deploy" key="url" is={["https://app"]} whenUnknown="hide">',
        '<Run id="inside" command="none" />',
        "</When>",
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.andThen(open, (rb) => Effect.andThen(rb.trust, rb.run("deploy"))),
    )
    const shown = await start(
      on,
      Effect.map(open, (rb) => rb.view.shown),
    )
    expect(shown).toEqual([{ index: 1 }, { index: 2, hidden: true }, { index: 3 }, { index: 4 }])
  })

  it("brings back the repository a done run registered, which the Files panel lists again", async () => {
    const on = machine('<Clone id="repo" url="https://example.com/acme/infra.git" />')
    const before = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("repo")
        return yield* (yield* Engine).getRepositories({ session: rb.view.session })
      }),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return yield* (yield* Engine).getRepositories({ session: rb.view.session })
      }),
    )
    expect(before).toEqual([{ block: blockId("repo"), folder: expect.stringMatching(/\/infra$/) }])
    expect(resumed).toEqual(before)
  })

  it("keeps a repository its block keeps out of the Files panel out of the list once the session resumes", async () => {
    const on = machine(
      [
        '<Clone id="shown" url="https://example.com/acme/infra.git" />',
        '<Unlisted id="helper" url="https://example.com/acme/helper.git" />',
      ].join("\n\n"),
    )
    const listed = Effect.gen(function* () {
      const rb = yield* open
      return yield* (yield* Engine).getRepositories({ session: rb.view.session })
    })
    const before = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("helper")
        yield* rb.run("shown")
        return yield* (yield* Engine).getRepositories({ session: rb.view.session })
      }),
    )
    const resumed = await start(on, listed)
    expect(before).toEqual([{ block: blockId("shown"), folder: expect.stringMatching(/\/infra$/) }])
    expect(resumed).toEqual(before)
  })

  it("brings back the branch a done run said its repository is on", async () => {
    const on = machine('<Branched id="repo" url="https://example.com/acme/infra.git" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("repo")
      }),
    )
    branchesChecked.length = 0
    const checkedOut = await start(
      on,
      Effect.gen(function* () {
        yield* open
        for (let tries = 0; tries < 5000 && branchesChecked.length === 0; tries++)
          yield* Effect.sleep("1 millis")
        return [...branchesChecked]
      }),
    )
    expect(checkedOut).toEqual([Option.some("release/1.2")])
  })

  const branchOnResume = (on: Machine) =>
    start(
      on,
      Effect.gen(function* () {
        yield* Effect.sync(() => (branchesChecked.length = 0))
        yield* open
        for (let tries = 0; tries < 5000 && branchesChecked.length === 0; tries++)
          yield* Effect.sleep("1 millis")
        return [...branchesChecked]
      }),
    )
  const runIn = (on: Machine, blocks: ReadonlyArray<string>) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        for (const block of blocks)
          expect(statusOf((yield* rb.run(block)).block)).toEqual({
            _tag: "Done",
            outcome: "success",
          })
      }),
    )
  const CLONE_AND_TWO = [
    '<Branched id="repo" url="https://example.com/acme/infra.git" />',
    '<Switches id="vpc" repository="repo" branch="add-vpc" />',
    '<Switches id="subnet" repository="repo" branch="add-subnet" />',
  ].join("\n\n")

  it("brings back the branch a later block that works in the repository left it on, and gives later blocks the branch the clone checked out", async () => {
    const on = machine(CLONE_AND_TWO)
    await runIn(on, ["repo", "vpc"])
    expect(await branchOnResume(on)).toEqual([Option.some("add-vpc")])
    await runIn(on, ["subnet"])
    expect(branchesRead).toEqual([Option.some("release/1.2"), Option.some("release/1.2")])
  })

  it("brings back the branch of the last run that changed it, of two blocks in one repository", async () => {
    const on = machine(CLONE_AND_TWO)
    await runIn(on, ["repo", "vpc", "subnet"])
    expect(await branchOnResume(on)).toEqual([Option.some("add-subnet")])
    await runIn(on, ["vpc"])
    expect(await branchOnResume(on)).toEqual([Option.some("add-vpc")])
  })

  it("brings back the branch a later block left the repository on before its run failed", async () => {
    const on = machine(
      [
        '<Branched id="repo" url="https://example.com/acme/infra.git" />',
        '<FailsOnBranch id="pr" repository="repo" branch="add-vpc" />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("repo")
        expect(statusOf((yield* rb.run("pr")).block)).toMatchObject({ _tag: "Failed" })
      }),
    )
    expect(await branchOnResume(on)).toEqual([Option.some("add-vpc")])
  })

  it("forgets the branch a later block left the repository on once the block that made it runs again, or is reset and runs again", async () => {
    const again = machine(CLONE_AND_TWO)
    await runIn(again, ["repo", "vpc"])
    expect(await branchOnResume(again)).toEqual([Option.some("add-vpc")])
    await runIn(again, ["repo"])
    expect(await branchOnResume(again)).toEqual([Option.some("release/1.2")])

    const reset = machine(CLONE_AND_TWO)
    await runIn(reset, ["repo", "vpc"])
    expect(await branchOnResume(reset)).toEqual([Option.some("add-vpc")])
    await start(
      reset,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.reset("repo")
        expect(statusOf((yield* rb.run("repo")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
      }),
    )
    expect(await branchOnResume(reset)).toEqual([Option.some("release/1.2")])
  })

  it("saves a reset: the block comes back as it was before it ran", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.reset("form")
        yield* rb.reset("deploy")
      }),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { form: yield* rb.form("form"), deploy: yield* rb.status("deploy") }
      }),
    )
    expect(valuesOf(resumed.form.fields).region).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(resumed.form.status).toEqual({ _tag: "Idle" })
    expect(resumed.deploy).toEqual({ _tag: "Idle" })
  })

  it("brings back a form's first Submit: a reader gets its values once it was submitted, even if reset since, and its starting values if never", async () => {
    const runbook = [
      [
        '<Form id="form">',
        "```yaml",
        "- name: region",
        "  type: string",
        "  required: true",
        "```",
        "</Form>",
      ].join("\n"),
      '<Run id="read" command="none" inputsId="form" />',
    ].join("\n\n")
    const heldByForm = {
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("form"), capability: "values" }],
    } as const
    const statuses = Effect.gen(function* () {
      const rb = yield* open
      return [yield* rb.status("form"), yield* rb.status("read")]
    })

    const typed = machine(runbook)
    await start(
      typed,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
      }),
    )
    expect(await start(typed, statuses)).toEqual([{ _tag: "Idle" }, heldByForm])

    const submitted = machine(runbook)
    await start(
      submitted,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
      }),
    )
    expect(await start(submitted, statuses)).toEqual([
      { _tag: "Done", outcome: "success" },
      { _tag: "Idle" },
    ])

    const reset = machine(runbook)
    await start(
      reset,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        yield* rb.reset("form")
      }),
    )
    expect(await start(reset, statuses)).toEqual([{ _tag: "Idle" }, { _tag: "Idle" }])
  })

  it("starts a session of its own for a runbook open already, and resumes the one closed last", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const ids = await start(
      on,
      Effect.gen(function* () {
        const a = yield* open
        yield* a.set("form", { region: "eu-west-1" })
        yield* TestClock.adjust("1 second")
        const b = yield* open
        yield* TestClock.adjust("1 second")
        yield* a.close
        const c = yield* open
        return { a: a.view, b: b.view, c: c.view }
      }),
      { testClock: true },
    )
    expect(ids.b.session).not.toBe(ids.a.session)
    expect(ids.b.resumed).toBeUndefined()
    expect(ids.c.session).toBe(ids.a.session)
    expect(ids.c.resumed).toBeDefined()
  })

  it("resumes a saved session once when two opens of its runbook come at once: the other starts a session of its own", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(
      on,
      Effect.andThen(open, (rb) => rb.close),
    )
    const first = makeHold()
    const second = makeHold()
    const opened = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        on.database.holding.set("putSession", first)
        const a = yield* Effect.forkChild(open, { startImmediately: true })
        yield* Deferred.await(first.reached)
        on.database.holding.set("putSession", second)
        const b = yield* Effect.forkChild(open, { startImmediately: true })
        yield* Deferred.await(second.reached)
        on.database.holding.delete("putSession")
        yield* Deferred.succeed(first.release, undefined)
        yield* Deferred.succeed(second.release, undefined)
        const views = [(yield* Fiber.join(a)).view, (yield* Fiber.join(b)).view]
        return { views, listed: (yield* engine.listSessions).map((s) => s.session) }
      }),
    )
    const [a, b] = opened.views
    expect(a!.resumed).toBeDefined()
    expect(b!.resumed).toBeUndefined()
    expect(b!.session).not.toBe(a!.session)
    expect(new Set(opened.listed)).toEqual(new Set([a!.session, b!.session]))
  })

  it("leaves a saved session to the next open when the open resuming it is cancelled", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const saved = await start(
      on,
      Effect.andThen(open, (rb) => Effect.as(rb.close, rb.view.session)),
    )
    const saving = makeHold()
    const reopened = await start(
      on,
      Effect.gen(function* () {
        on.database.holding.set("putSession", saving)
        const cancelled = yield* Effect.forkChild(open, { startImmediately: true })
        yield* Deferred.await(saving.reached)
        on.database.holding.delete("putSession")
        yield* Fiber.interrupt(cancelled)
        return (yield* open).view
      }),
    )
    expect(reopened.session).toBe(saved)
    expect(reopened.resumed).toBeDefined()
  })

  it("goes on with its event sequence when resumed, so an `after` from before replays what came since", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const last = (
      await start(
        on,
        Effect.andThen(open, (rb) => rb.close),
      )
    ).at(-1)!
    expect(last.event._tag).toBe("SessionClosed")
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const since = yield* Effect.forkChild(
          Stream.runCollect(engine.events({ session: rb.view.session, after: last.sequence })),
        )
        const all = yield* rb.close
        return { all, since: yield* Fiber.join(since) }
      }),
    )
    expect(resumed.all[0]?.sequence).toBe(last.sequence + 1)
    expect(resumed.since.map((e) => e.sequence)).toEqual(resumed.all.map((e) => e.sequence))
  })

  it("starts a resumed session past every sequence the earlier one reserved when its close was not saved", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const last = (
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          on.database.failing.add("putSession")
          return yield* rb.close
        }),
      )
    ).at(-1)!
    on.database.failing.delete("putSession")
    const first = await start(
      on,
      Effect.andThen(open, (rb) => Effect.map(rb.close, (events) => events[0]?.sequence)),
    )
    expect(first).toBe(SEQUENCE_RESERVE)
    expect(first).toBeGreaterThan(last.sequence)
  })

  it("goes on when the database refuses every save", async () => {
    const on = machine(FORM_AND_DEPLOY)
    for (const call of ["putSession", "putEvent", "deleteEvent", "latest", "events"] as const)
      on.database.failing.add(call)
    const deployed = await start(
      on,
      Effect.gen(function* () {
        yield* fillAndDeploy
        const rb = yield* open
        return rb.view.resumed
      }),
    )
    expect(deployed).toBeUndefined()
  })

  it("says it is not saved, and why, while the database refuses its saves, and that it is again once one succeeds", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const found = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const engine = yield* Engine
        const notSaved = Effect.map(
          engine.getSession({ session: rb.view.session }),
          (view) => view.notSaved,
        )
        const before = yield* notSaved
        on.database.failing.add("putEvent")
        yield* rb.set("form", { region: "eu-west-1" })
        const refused = yield* notSaved
        yield* rb.set("form", { region: "eu-west-2" })
        on.database.failing.delete("putEvent")
        yield* rb.set("form", { region: "eu-west-3" })
        const after = yield* notSaved
        const events = yield* rb.close
        return {
          before,
          refused,
          after,
          changes: events.flatMap(({ event }) =>
            event._tag === "NotSavedChanged" ? [event.notSaved] : [],
          ),
        }
      }),
    )
    expect(found.before).toBeUndefined()
    expect(found.refused).toEqual({
      message: expect.stringContaining("The session store could not putEvent: disk error"),
    })
    expect(found.after).toBeUndefined()
    expect(found.changes).toEqual([found.refused, undefined])
  })

  it("says nothing of a save refused while it closes", async () => {
    const on = machine('<Run id="hang" command="hang" />')
    const events = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.start("hang")
        on.database.failing.add("putEvent")
        return yield* rb.close
      }),
    )
    expect(events.at(-1)?.event._tag).toBe("SessionClosed")
    expect(events.filter(({ event }) => event._tag === "NotSavedChanged")).toEqual([])
  })
})

const CLOUD_INFO: ProviderInfo = {
  methods: [],
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn" },
  ],
  sources: [],
  requirements: [],
  names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "token"],
}

const WHO: Identity = {
  principal: "arn:cloud::111:role/Admin",
  kind: "role",
  method: "sso",
  targets: { account: { id: "111", name: "acct-111" }, role: { id: "Admin", name: "Admin" } },
}

const CLOUD_ENV: CredentialEnv = {
  values: [
    {
      name: "CLOUD_TOKEN",
      value: Redacted.make("tok-SECRET"),
      sensitive: true,
      to: ["env"],
      file: false,
    },
    {
      name: "CLOUD_ACCOUNT",
      value: Redacted.make("111"),
      sensitive: false,
      to: ["env"],
      file: false,
    },
  ],
  expiresAt: Option.none(),
}

const cloud =
  (finds: (source: ResolvedSource) => boolean, identity: Identity = WHO) =>
  (): ScriptedProvider => ({
    info: CLOUD_INFO,
    env: Effect.succeed(CLOUD_ENV),
    detect: (sources) =>
      Effect.succeed(
        Option.fromUndefinedOr(
          sources.find(finds) === undefined ? undefined : { identity, source: "env" },
        ),
      ),
  })

const inEnvironment = cloud((source) => source.kind === "env")
const inSavedValues = cloud(
  (source) =>
    source.kind === "values" &&
    source.from === "cloud" &&
    source.values.CLOUD_TOKEN !== undefined &&
    Redacted.value(source.values.CLOUD_TOKEN.value) === "tok-SECRET" &&
    source.values.CLOUD_TOKEN.secret &&
    source.values.CLOUD_ACCOUNT?.secret === false,
)
const findsNothing = cloud(() => false)

const NO_ROLE: Identity = { ...WHO, targets: { account: WHO.targets.account!, role: null } }
const withoutRole = (finds: (source: ResolvedSource) => boolean) => (): ScriptedProvider => ({
  ...cloud(finds, NO_ROLE)(),
  targets: () =>
    Effect.fail(
      new CredentialError({
        kind: "invalidParams",
        message: "There is no role to choose for these credentials.",
      }),
    ),
})

const PINNED = '<CloudLogin id="cloud" account="111" role="Admin" />'

const signedIn = Effect.gen(function* () {
  const rb = yield* open
  yield* rb.trust
  return yield* rb.until("cloud", "Ready")
})

const detectedIn = (calls: ReadonlyArray<ProviderCall>) =>
  calls.flatMap(({ block, method, args }) =>
    block === "cloud" && method === "detect"
      ? [(args[0] as ReadonlyArray<ResolvedSource>).map((source) => source.kind)]
      : [],
  )

const decodeId = Schema.decodeSync(SessionId)
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const alwaysFirst = Effect.provideService(Random.Random, {
  nextIntUnsafe: () => 0,
  nextDoubleUnsafe: () => 0,
})

const savedRow = (id: string, name: string): SessionRow => ({
  id,
  name,
  runbook: "/rb/other/runbook.mdx",
  createdAt: 0,
  usedAt: Date.now(),
  trusted: Option.none(),
  nextSequence: 0,
  finishedAt: Option.none(),
  launchedFrom: Option.none(),
})

describe("a resumed run's plan", () => {
  it("comes back marked as from an earlier run, until the block runs again", async () => {
    const on = machine('<Plans id="p" command="small" args={["live/app"]} />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("p")
        expect((yield* rb.task("p")).plan).not.toHaveProperty("fromEarlierRun")
      }),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const { plan } = yield* rb.task("p")
        expect(plan?.summary.units.map((u) => u.name)).toEqual(["live/app"])
        expect(plan?.fromEarlierRun).toBe(true)
        yield* rb.trust
        yield* rb.run("p")
        const again = (yield* rb.task("p")).plan
        expect(again?.summary.units.map((u) => u.name)).toEqual(["live/app"])
        expect(again).not.toHaveProperty("fromEarlierRun")
      }),
    )
  })

  it("is saved with a run that failed, which comes back failed with it", async () => {
    const on = machine('<Plans id="p" command="fails" args={["live/app"]} />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("p")
        expect((yield* rb.task("p")).status).toMatchObject({ _tag: "Failed" })
      }),
    )
    const task = await start(on, Effect.flatten(Effect.map(open, (rb) => rb.task("p"))))
    expect(task.status).toMatchObject({ _tag: "Failed" })
    expect(task.plan?.summary.units.map((u) => u.name)).toEqual(["live/app"])
    expect(task.plan?.fromEarlierRun).toBe(true)
  })

  it("is saved cut to 256 KiB of JSON, from its last unit back, its totals whole", async () => {
    const on = machine('<Plans id="p" command="big" args={["a", "b"]} />')
    const live = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("p")
        return (yield* rb.task("p")).plan?.summary
      }),
    )
    expect(JSON.stringify(live).length).toBeGreaterThan(256 * 1024)
    const resumed = await start(on, Effect.map(open, (rb) => rb.task("p")).pipe(Effect.flatten))
    const summary = resumed.plan?.summary
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(256 * 1024)
    expect(summary?.totals).toEqual(live?.totals)
    expect(summary?.units[0]).toEqual(live?.units[0])
    expect(summary?.units[1]?.resources.flatMap((r) => r.attributes)).toEqual([])
    expect(summary?.units[1]?.resources[0]?.omittedAttributes).toBe(1)
  })

  it("keeps a unit planned whose outputs, its only changes, are too many to list", async () => {
    const on = machine('<Plans id="p" command="outputs" args={["live/app"]} />')
    const unit = { outcome: "planned", outputs: [], omittedOutputs: 500 } as const
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("p")
        expect((yield* rb.task("p")).plan?.summary.units).toMatchObject([unit])
      }),
    )
    const resumed = await start(on, Effect.flatten(Effect.map(open, (rb) => rb.task("p"))))
    expect(resumed.plan?.summary.units).toMatchObject([unit])
  })

  it("gives each unit of a plan saved without outcomes its outcome", async () => {
    const BETA_2_PLAN = `{"units":[{"name":"live/app","planned":true,"counts":{"add":0,"change":0,"destroy":1,"replace":0,"import":0,"forget":0,"move":0},"resources":[{"address":"terraform_data.old","action":"delete","attributes":[]}],"outputs":[],"result":"succeeded"},{"name":"live/broken","planned":false,"error":"The file isn't valid JSON.","counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[]},{"name":"live/db","planned":true,"counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[]},{"name":"live/failed","planned":false,"counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[],"result":"failed","reason":"run error"},{"name":"live/ignored","planned":true,"counts":{"add":0,"change":0,"destroy":1,"replace":0,"import":0,"forget":0,"move":0},"resources":[{"address":"terraform_data.old","action":"delete","attributes":[]}],"outputs":[],"result":"succeeded","reason":"error ignored","cause":"flaky"},{"name":"live/later","planned":false,"counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[],"result":"early exit","reason":"ancestor error","cause":"live/failed"},{"name":"live/off","planned":false,"counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[],"result":"excluded","reason":"exclude block"},{"name":"live/partway","planned":true,"errored":true,"counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[]},{"name":"live/quiet","planned":false,"counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[],"result":"succeeded"},{"name":"live/retried","planned":true,"counts":{"add":0,"change":0,"destroy":1,"replace":0,"import":0,"forget":0,"move":0},"resources":[{"address":"terraform_data.old","action":"delete","attributes":[]}],"outputs":[],"result":"succeeded","reason":"retry succeeded"},{"name":"live/zone","planned":true,"counts":{"add":0,"change":0,"destroy":0,"replace":0,"import":0,"forget":0,"move":0},"resources":[],"outputs":[],"omittedOutputs":40}],"totals":{"add":0,"change":0,"destroy":3,"replace":0,"import":0,"forget":0,"move":0}}`
    const on = machine('<Plans id="p" command="small" args={["live/app"]} />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("p")
      }),
    )
    const saved = on.database.events().find((row) => row.block === "p" && row.kind === "run")
    if (saved === undefined) throw new Error("The run was not saved.")
    const payload = JSON.parse(Option.getOrThrow(testPlaintext(saved.payload))) as object
    expect(payload).toHaveProperty("plan.units")
    expect(JSON.stringify(payload)).not.toContain('"outcome":"planned"')
    on.database.put({
      ...saved,
      payload: testCiphertext(JSON.stringify({ ...payload, plan: JSON.parse(BETA_2_PLAN) })),
    })
    const task = await start(on, Effect.flatten(Effect.map(open, (rb) => rb.task("p"))))
    expect(task.plan?.summary.units.map((u) => [u.name, u.outcome])).toEqual([
      ["live/app", "planned"],
      ["live/broken", "unreadable"],
      ["live/db", "noChanges"],
      ["live/failed", "failed"],
      ["live/ignored", "errorIgnored"],
      ["live/later", "stoppedEarly"],
      ["live/off", "excluded"],
      ["live/partway", "erroredPartway"],
      ["live/quiet", "noPlan"],
      ["live/retried", "plannedOnRetry"],
      ["live/zone", "planned"],
    ])
    expect(task.plan?.summary.units.at(-1)).toMatchObject({ outputs: [], omittedOutputs: 40 })
  })

  it("is left out, and the run brought back, when this Runbooks can't read it", async () => {
    const on = machine('<Plans id="p" command="small" args={["live/app"]} />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("p")
      }),
    )
    const saved = on.database.events().find((row) => row.block === "p" && row.kind === "run")
    if (saved === undefined) throw new Error("The run was not saved.")
    const payload = Option.getOrThrow(testPlaintext(saved.payload))
    expect(payload).toContain('"totals":{"add":1,')
    on.database.put({
      ...saved,
      payload: testCiphertext(payload.replace('"totals":{"add":1,', '"totals":{"add":"one",')),
    })
    const task = await start(on, Effect.flatten(Effect.map(open, (rb) => rb.task("p"))))
    expect(task.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(task).not.toHaveProperty("plan")
  })
})

describe("a session's name", () => {
  const rename = (session: SessionId, name: string) =>
    Effect.flatMap(Engine, (engine) => engine.renameSession({ session, name }))
  const listed = Effect.flatMap(Engine, (engine) => engine.listSessions)

  it("is an adjective and a noun for a new session, whose id is a version 7 UUID, and a resumed one keeps both", async () => {
    const on = machine(FORM)
    const first = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(first.name).toMatch(/^[a-z]+-[a-z]+$/)
    expect(first.session).toMatch(V7)
    expect(on.database.sessions().map(({ id, name }) => ({ id, name }))).toEqual([
      { id: first.session, name: first.name },
    ])

    const again = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect({ session: again.session, name: again.name }).toEqual({
      session: first.session,
      name: first.name,
    })
  })

  it("changes as a person renames it, said once in an event, and the next open resumes it by that name", async () => {
    const on = machine(FORM)
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const renamed = yield* rename(rb.view.session, "prod-deploy")
        const again = yield* rename(rb.view.session, "prod-deploy")
        const summary = yield* listed
        const view = yield* Effect.flatMap(Engine, (engine) =>
          engine.getSession({ session: rb.view.session }),
        )
        const events = yield* rb.close
        return { renamed, again, summary, view, events }
      }),
    )
    expect(first.renamed).toEqual({ _tag: "Renamed", name: sessionName("prod-deploy") })
    expect(first.again).toEqual({ _tag: "Renamed", name: sessionName("prod-deploy") })
    expect(first.summary.map(({ name }) => name)).toEqual([sessionName("prod-deploy")])
    expect(first.view.name).toBe(sessionName("prod-deploy"))
    expect(
      first.events.flatMap(({ event }) => (event._tag === "SessionRenamed" ? [event.name] : [])),
    ).toEqual([sessionName("prod-deploy")])
    expect(on.database.sessions().map(({ name }) => name)).toEqual(["prod-deploy"])

    const again = await start(
      on,
      Effect.map(open, (rb) => rb.view.name),
    )
    expect(again).toBe(sessionName("prod-deploy"))
  })

  it("refuses a name a session may not have, and one another open or saved session has", async () => {
    const on = machine(FORM)
    await putSession(on, savedRow("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70", "calm-cedar"))
    const found = await start(
      on,
      Effect.gen(function* () {
        const a = yield* open
        const b = yield* open
        const { session } = b.view
        return {
          empty: yield* rename(session, ""),
          spaced: yield* rename(session, "Prod Deploy"),
          long: yield* rename(session, "a".repeat(64)),
          open: yield* rename(session, a.view.name),
          saved: yield* rename(session, "calm-cedar"),
          unknown: yield* Effect.flip(
            rename(Schema.decodeSync(SessionId)("00000000-0000-7000-8000-0000000000ff"), "fine"),
          ),
          names: (yield* listed).map(({ name }) => name),
          before: { a: a.view.name, b: b.view.name },
        }
      }),
    )
    expect(found.empty).toEqual({ _tag: "NameInvalid", problem: "Enter a name." })
    expect(found.spaced).toEqual({
      _tag: "NameInvalid",
      problem:
        "Use lowercase letters, digits and hyphens, with a letter or digit at each end and no two hyphens in a row.",
    })
    expect(found.long).toEqual({
      _tag: "NameInvalid",
      problem: "A session name can be at most 63 characters.",
    })
    expect(found.open).toEqual({ _tag: "NameTaken" })
    expect(found.saved).toEqual({ _tag: "NameTaken" })
    expect(found.unknown).toMatchObject({ _tag: "UnknownSession" })
    expect(found.names).toEqual([found.before.a, found.before.b])
  })

  it("is not an open session's when nothing is saved, as in a database that refuses every save", async () => {
    const on = machine(FORM)
    on.database.failing.add("putSession")
    const found = await start(
      on,
      Effect.gen(function* () {
        const a = (yield* open).view
        const b = (yield* open).view
        return { a: a.name, b: b.name, renamed: yield* rename(b.session, a.name) }
      }).pipe(alwaysFirst),
    )
    expect(on.database.sessions()).toEqual([])
    expect(found).toEqual({
      a: sessionName("agile-acorn"),
      b: sessionName("agile-acorn-2"),
      renamed: { _tag: "NameTaken" },
    })
  })

  it("is one no open, opening or saved session has, ending with the session's id", async () => {
    const on = machine(FORM)
    await putSession(on, savedRow("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70", "agile-acorn-3"))
    const names = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* open).view.name
        const held = makeHold()
        on.database.holding.set("putSession", held)
        const second = yield* Effect.forkChild(Effect.map(open, (rb) => rb.view.name))
        yield* Deferred.await(held.reached)
        const alsoHeld = makeHold()
        on.database.holding.set("putSession", alsoHeld)
        const third = yield* Effect.forkChild(Effect.map(open, (rb) => rb.view.name))
        yield* Deferred.await(alsoHeld.reached)
        on.database.holding.delete("putSession")
        yield* Deferred.succeed(held.release, undefined)
        yield* Deferred.succeed(alsoHeld.release, undefined)
        const opening = [yield* Fiber.join(second), yield* Fiber.join(third)]
        for (let n = 5; n <= 20; n++)
          yield* Effect.flatMap(SessionDatabase, (db) =>
            db.putSession(
              savedRow(
                `0199a5c2-7e3b-7c4d-9a1f-${String(n).padStart(12, "0")}`,
                `agile-acorn-${n}`,
              ),
            ),
          ).pipe(Effect.provide(on.database.layer))
        const last = (yield* open).view
        return { first, opening, last }
      }).pipe(alwaysFirst),
    )
    expect(names.first).toBe(sessionName("agile-acorn"))
    expect(names.opening).toEqual([sessionName("agile-acorn-2"), sessionName("agile-acorn-4")])
    expect(names.last.name).toBe(sessionName(`agile-acorn-${names.last.session}`))
  })
})

const savedSession = Effect.gen(function* () {
  const { session } = (yield* open).view
  yield* Effect.flatMap(Engine, (engine) => engine.closeSession({ session }))
  return session
})

describe("the saved sessions", () => {
  const engineDo = <A, E>(use: (engine: Engine["Service"]) => Effect.Effect<A, E, Caller>) =>
    Effect.flatMap(Engine, use)
  const list = engineDo((engine) => engine.listSavedSessions({}))
  const opens = engineDo((engine) => engine.listSessions)
  const FINISHING = `${FORM}\n\n<Wrap id="done" />`

  it("lists only the LIMITS.maxSavedSessions used last, and says when there are more", async () => {
    const on = machine(FORM)
    const row = (n: number) => ({
      ...savedRow(`0199a5c2-7e3b-7c4d-9a1f-${String(n).padStart(12, "0")}`, `saved-${n}`),
      usedAt: Date.now() - n * 1_000,
    })
    const read = Effect.map(list, ({ sessions, more }) => ({
      names: sessions.map(({ name }): string => name),
      more,
    }))
    const found = await start(
      on,
      Effect.gen(function* () {
        for (let n = 0; n < LIMITS.maxSavedSessions; n++)
          yield* Effect.promise(() => putSession(on, row(n)))
        const full = yield* read
        yield* Effect.promise(() => putSession(on, row(LIMITS.maxSavedSessions)))
        return { full, over: yield* read }
      }),
    )
    const names = Array.from({ length: LIMITS.maxSavedSessions }, (_, n) => `saved-${n}`)
    expect(found.full).toEqual({ names, more: false })
    expect(found.over).toEqual({ names, more: true })
  })

  it("lists every runbook's, the most recently used first, saying which is open, finished, or has no runbook", async () => {
    const on = machine(FINISHING)
    await putSession(on, {
      ...savedRow("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70", "calm-cedar"),
      usedAt: Date.now() - 86_400_000,
    })
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("done")
        return rb.view
      }),
    )
    await lastUseIsPast(on)
    const found = await start(
      on,
      Effect.gen(function* () {
        const second = (yield* open).view
        on.database.failing.add("putSession")
        yield* engineDo((engine) =>
          engine.renameSession({ session: second.session, name: "steady-heron" }),
        )
        on.database.failing.delete("putSession")
        return { second, listed: yield* list }
      }),
    )
    expect(found.listed.more).toBe(false)
    expect<unknown>(
      found.listed.sessions.map(({ session, name, openedBy, runbookFound, finishedAt, path }) => ({
        session,
        name,
        openedBy,
        runbookFound,
        finished: finishedAt !== undefined,
        path,
      })),
    ).toEqual([
      {
        session: found.second.session,
        name: "steady-heron",
        openedBy: "person",
        runbookFound: true,
        finished: false,
        path: RUNBOOK,
      },
      {
        session: first.session,
        name: first.name,
        openedBy: undefined,
        runbookFound: true,
        finished: true,
        path: RUNBOOK,
      },
      {
        session: "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70",
        name: "calm-cedar",
        openedBy: undefined,
        runbookFound: false,
        finished: false,
        path: "/rb/other/runbook.mdx",
      },
    ])
  })

  it("resumes a finished one in place of the open session, which closes and stays saved, and it stays finished, with its folder", async () => {
    const on = machine(FINISHING)
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("done")
        on.files[`/work/${rb.view.session}/notes.txt`] = "a script's"
        yield* rb.close
        return rb.view
      }),
    )
    expect(on.files[`/work/${first.session}/notes.txt`]).toBe("a script's")
    const found = await start(
      on,
      Effect.gen(function* () {
        const second = (yield* open).view
        const resumed = yield* engineDo((engine) =>
          engine.resumeSession({ session: first.session, replacing: second.session }),
        )
        const form = yield* engineDo((engine) =>
          engine.getBlock({ session: first.session, block: blockId("form"), logLimit: 10 }),
        )
        return { second, resumed, form, open: yield* opens }
      }),
    )
    if (found.resumed._tag !== "Opened") throw new Error("not opened")
    const { session: view } = found.resumed
    expect(view.session).toBe(first.session)
    expect(view.name).toBe(first.name)
    expect(view.resumed?.finishedAt).toBeDefined()
    expect(valuesOf(asForm(found.form).fields).region).toEqual({
      _tag: "Shown",
      value: "eu-west-1",
    })
    expect(found.open.map(({ session }) => session)).toEqual([first.session])
    expect(
      on.database
        .sessions()
        .map(({ id, finishedAt }) => ({ id, finished: Option.isSome(finishedAt) })),
    ).toEqual(
      expect.arrayContaining([
        { id: first.session, finished: true },
        { id: found.second.session, finished: false },
      ]),
    )
    const third = await start(
      on,
      Effect.map(open, (rb) => rb.view.session),
    )
    expect(third).toBe(found.second.session)
  })

  it("answers an open session's view, closing the one it replaces, and refuses one that is not saved", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const a = (yield* open).view
        const b = (yield* open).view
        const again = yield* engineDo((engine) =>
          engine.resumeSession({ session: a.session, replacing: b.session }),
        )
        const self = yield* engineDo((engine) =>
          engine.resumeSession({ session: a.session, replacing: a.session }),
        )
        const unknown = yield* Effect.flip(
          engineDo((engine) =>
            engine.resumeSession({ session: decodeId("0199a5c2-0000-7000-8000-000000000000") }),
          ),
        )
        const unknownReplaced = yield* Effect.flip(
          engineDo((engine) =>
            engine.resumeSession({
              session: a.session,
              replacing: decodeId("00000000-0000-7000-8000-0000000000ff"),
            }),
          ),
        )
        return { a, again, self, unknown, unknownReplaced, open: yield* opens }
      }),
    )
    expect(found.again._tag === "Opened" && found.again.session.session).toBe(found.a.session)
    expect(found.self._tag === "Opened" && found.self.session.session).toBe(found.a.session)
    expect(found.unknown).toMatchObject({ _tag: "UnknownSession" })
    expect(found.unknownReplaced).toMatchObject({
      _tag: "UnknownSession",
      session: "00000000-0000-7000-8000-0000000000ff",
    })
    expect(found.open.map(({ session }) => session)).toEqual([found.a.session])
  })

  it("shows a session resumed while it was open behind", async () => {
    const found = await start(
      machine(FORM),
      Effect.gen(function* () {
        const a = (yield* open).view.session
        const b = (yield* open).view.session
        const c = (yield* open).view.session
        yield* engineDo((engine) => engine.resumeSession({ session: a, replacing: c }))
        return { a, b, c, open: yield* opens }
      }),
    )
    expect(shownSession(found.open)?.session).toBe(found.a)
    expect(found.open.map(({ session }) => session)).toEqual([found.b, found.a])
  })

  it("keeps a script running, with its log, in a session resumed while it was open behind", async () => {
    const on = machine('<Run id="hang" command="hang" />')
    const found = await start(
      on,
      Effect.gen(function* () {
        const a = yield* open
        yield* a.trust
        yield* a.start("hang")
        const b = (yield* open).view.session
        yield* engineDo((engine) => engine.resumeSession({ session: a.view.session, replacing: b }))
        return { a: a.view.session, status: yield* a.status("hang"), open: yield* opens }
      }),
    )
    expect(found.status).toMatchObject({ _tag: "Running" })
    expect(found.open.map(({ session }) => session)).toEqual([found.a])
  })

  it("keeps the order of the open sessions when a resume is refused or fails", async () => {
    const on = machine(FORM)
    const gone = "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70"
    await putSession(on, savedRow(gone, "calm-cedar"))
    const found = await start(
      on,
      Effect.gen(function* () {
        const a = (yield* open).view.session
        const agents = yield* engineDo((engine) => engine.openSession({ path: RUNBOOK })).pipe(
          Effect.provideService(Caller, { origin: "agent" }),
        )
        if (agents._tag !== "Opened") throw new Error("not opened")
        const b = (yield* open).view.session
        const refused = yield* engineDo((engine) =>
          engine.resumeSession({ session: agents.session.session, replacing: b }),
        )
        const failed = yield* Effect.flip(
          engineDo((engine) => engine.resumeSession({ session: decodeId(gone), replacing: b })),
        )
        return { a, agent: agents.session.session, b, refused, failed, open: yield* opens }
      }),
    )
    expect(found.refused).toEqual({ _tag: "SessionOpen" })
    expect(found.failed).toMatchObject({ _tag: "RunbookUnreadable" })
    expect(found.open.map(({ session }) => session)).toEqual([found.a, found.agent, found.b])
  })

  it("refuses a session an agent has open, closing nothing, as the window does not take it over", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const agents = yield* engineDo((engine) => engine.openSession({ path: RUNBOOK })).pipe(
          Effect.provideService(Caller, { origin: "agent" }),
        )
        if (agents._tag !== "Opened") throw new Error("not opened")
        const mine = (yield* open).view
        const refused = yield* engineDo((engine) =>
          engine.resumeSession({ session: agents.session.session, replacing: mine.session }),
        )
        const alone = yield* engineDo((engine) =>
          engine.resumeSession({ session: agents.session.session }),
        )
        return {
          agents: agents.session.session,
          mine: mine.session,
          refused,
          alone,
          open: yield* opens,
        }
      }),
    )
    expect(found.refused).toEqual({ _tag: "SessionOpen" })
    expect(found.alone).toEqual({ _tag: "SessionOpen" })
    expect(found.open.map(({ session, openedBy }) => ({ session, openedBy }))).toEqual(
      expect.arrayContaining([
        { session: found.agents, openedBy: "agent" },
        { session: found.mine, openedBy: "person" },
      ]),
    )
    expect(found.open).toHaveLength(2)
  })

  it("starts the open session's runbook over in a new session, in its place, keeping the old one saved, with what it did", async () => {
    const on = machine(
      `${FORM.replace("  type: string", "  type: string\n  default: us-east-1")}\n\n${DEPLOY}`,
    )
    const deployIn = (session: SessionId) =>
      Effect.map(
        engineDo((engine) => engine.getBlock({ session, block: blockId("deploy"), logLimit: 10 })),
        asTask,
      )
    const found = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1", token: "tok-SECRET" })
        yield* rb.run("deploy")
        const deployed = yield* deployIn(rb.view.session)
        const reset = yield* engineDo((engine) => engine.resetSession({ session: rb.view.session }))
        if (reset._tag !== "Opened") throw new Error("not opened")
        const form = yield* engineDo((engine) =>
          engine.getBlock({ session: reset.session.session, block: blockId("form"), logLimit: 10 }),
        )
        const undone = (yield* deployIn(reset.session.session)).status
        return { old: rb.view, deployed, fresh: reset.session, form, undone, open: yield* opens }
      }),
    )
    expect(found.fresh.session).not.toBe(found.old.session)
    expect(found.fresh.name).not.toBe(found.old.name)
    expect(found.fresh.trust.trusted).toBe(false)
    expect(found.fresh.resumed).toBeUndefined()
    expect(found.undone).toEqual(UNTRUSTED)
    expect(valuesOf(asForm(found.form).fields).region).toEqual({
      _tag: "Shown",
      value: "us-east-1",
    })
    expect(valuesOf(asForm(found.form).fields).token).toBeUndefined()
    expect(found.open.map(({ session }) => session)).toEqual([found.fresh.session])
    expect(
      on.database
        .sessions()
        .map(({ id }) => id)
        .sort(),
    ).toEqual([found.old.session, found.fresh.session].sort())
    const next = await start(
      on,
      Effect.gen(function* () {
        const { session } = (yield* open).view
        yield* engineDo((engine) => engine.resumeSession({ session: found.old.session }))
        return { session, old: yield* deployIn(found.old.session) }
      }),
    )
    expect(next.session).toBe(found.fresh.session)
    expect(found.deployed.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(next.old).toMatchObject({
      status: found.deployed.status,
      outputs: found.deployed.outputs,
      log: { lines: found.deployed.log?.lines },
    })
  })

  it("leaves a session that closed and opened again while a reset of it started over to the one that opened", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const old = (yield* open).view.session
        const held = makeHold()
        on.database.holding.set("putSession", held)
        const resetting = yield* Effect.forkChild(
          engineDo((engine) => engine.resetSession({ session: old })),
        )
        yield* Deferred.await(held.reached)
        on.database.holding.delete("putSession")
        yield* engineDo((engine) => engine.closeSession({ session: old }))
        const again = yield* engineDo((engine) => engine.resumeSession({ session: old }))
        const andAgain = yield* engineDo((engine) => engine.resumeSession({ session: old }))
        yield* Deferred.succeed(held.release, undefined)
        const reset = yield* Fiber.join(resetting)
        return {
          old,
          again: again._tag,
          andAgain: andAgain._tag,
          reset: reset._tag === "Opened" ? reset.session.session : reset._tag,
          open: (yield* opens).map(({ session }): string => session),
          still: yield* engineDo((engine) => engine.getSession({ session: old })).pipe(
            Effect.map(({ session }) => session),
            Effect.catchTag("UnknownSession", () => Effect.succeed("gone")),
          ),
        }
      }),
    )
    expect(found.again).toBe("Opened")
    expect(found.andAgain).toBe("Opened")
    expect(found.reset).not.toBe(found.old)
    expect([...found.open].sort()).toEqual([found.old, found.reset].sort())
    expect(found.still).toBe(found.old)
  })

  it("resets a session that closed and opened again while a reset of it started over, as the first reset leaves it open", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const old = (yield* open).view.session
        const reset = Effect.flatMap(Engine, (engine) =>
          engine.resetSession({ session: old }),
        ).pipe(
          Effect.match({
            onFailure: ({ _tag }): string => _tag,
            onSuccess: (result): string =>
              result._tag === "Opened" ? result.session.session : result._tag,
          }),
        )
        const held = Effect.gen(function* () {
          const hold = makeHold()
          on.database.holding.set("putSession", hold)
          const resetting = yield* Effect.forkChild(reset)
          yield* Deferred.await(hold.reached)
          on.database.holding.delete("putSession")
          return {
            ends: Effect.andThen(Deferred.succeed(hold.release, undefined), Fiber.join(resetting)),
          }
        })
        const first = yield* held
        yield* engineDo((engine) => engine.closeSession({ session: old }))
        yield* engineDo((engine) => engine.resumeSession({ session: old }))
        const second = yield* held
        const firstOpened = yield* first.ends
        const third = yield* reset
        const secondOpened = yield* second.ends
        return {
          first: firstOpened,
          second: secondOpened,
          third,
          open: (yield* opens).map(({ session }): string => session),
        }
      }),
    )
    expect(found.third).toBe("SessionBusy")
    expect([...found.open].sort()).toEqual([found.first, found.second].sort())
  })

  const replacements: Record<
    "reset" | "switch",
    (
      shown: SessionId,
      target: SessionId,
    ) => Effect.Effect<
      ResumeResult,
      UnknownSession | SessionBusy | RunbookUnreadable | Forbidden | SessionsUnreadable,
      Engine | RunbookReloads | Caller
    >
  > = {
    reset: (shown) => engineDo((engine) => engine.resetSession({ session: shown })),
    switch: (shown, target) =>
      engineDo((engine) => engine.resumeSession({ session: target, replacing: shown })),
  }

  for (const [first, second] of [
    ["reset", "reset"],
    ["switch", "switch"],
    ["reset", "switch"],
    ["switch", "reset"],
  ] as const)
    it(`refuses a ${second} of a session a ${first} is replacing, so one session opens in its place`, async () => {
      const on = machine(FORM)
      const found = await start(
        on,
        Effect.gen(function* () {
          const a = (yield* open).view.session
          const b = (yield* open).view.session
          const shown = (yield* open).view.session
          yield* engineDo((engine) => engine.closeSession({ session: a }))
          yield* engineDo((engine) => engine.closeSession({ session: b }))
          const held = makeHold()
          on.database.holding.set("putSession", held)
          const firstFiber = yield* Effect.forkChild(replacements[first](shown, a))
          yield* Deferred.await(held.reached)
          const secondFiber = yield* Effect.forkChild(replacements[second](shown, b), {
            startImmediately: true,
          })
          yield* Effect.yieldNow
          on.database.holding.delete("putSession")
          yield* Deferred.succeed(held.release, undefined)
          const opened = yield* Fiber.join(firstFiber)
          const refused = yield* Fiber.join(secondFiber).pipe(
            Effect.match({ onFailure: (error) => error, onSuccess: (result) => result._tag }),
          )
          return {
            shown,
            opened: opened._tag === "Opened" ? opened.session.session : opened._tag,
            refused,
            open: (yield* opens).map(({ session }): string => session),
          }
        }),
      )
      expect(found.open).toEqual([found.opened])
      expect(found.refused).toEqual(new SessionBusy({ session: found.shown }))
    })

  it("lets a session a reset or a switch failed to replace be replaced once it has failed", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const saved = (yield* open).view.session
        const shown = (yield* open).view.session
        yield* engineDo((engine) => engine.closeSession({ session: saved }))
        const runbook = on.files[RUNBOOK]!
        delete on.files[RUNBOOK]
        const failed = yield* Effect.all([
          Effect.flip(replacements.reset(shown, saved)),
          Effect.flip(replacements.switch(shown, saved)),
        ])
        on.files[RUNBOOK] = runbook
        const reset = yield* replacements.reset(shown, saved)
        return {
          failed: failed.map(({ _tag }) => _tag),
          reset: reset._tag === "Opened" ? reset.session.session : reset._tag,
          open: (yield* opens).map(({ session }): string => session),
        }
      }),
    )
    expect(found.failed).toEqual(["RunbookUnreadable", "RunbookUnreadable"])
    expect(found.open).toEqual([found.reset])
  })

  it("refuses a resume of, or a switch to, a session another command is closing, and a launch resumes none", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const launched = yield* engineDo((engine) =>
          engine.launchRunbook({ path: RUNBOOK, launchedFrom: "/work/infra" }),
        )
        if (launched._tag !== "Opened") throw new Error("not opened")
        const closed = launched.session.session
        const shown = (yield* open).view.session
        const held = makeHold()
        on.database.holding.set("putSession", held)
        const closing = yield* Effect.forkChild(
          engineDo((engine) => engine.closeSession({ session: closed })),
        )
        yield* Deferred.await(held.reached)
        on.database.holding.delete("putSession")
        const answer = Effect.match({
          onFailure: (error: { readonly _tag: string }): unknown => error,
          onSuccess: ({ _tag }: { readonly _tag: string }): unknown => _tag,
        })
        const resumed = yield* engineDo((engine) => engine.resumeSession({ session: closed })).pipe(
          answer,
        )
        const switched = yield* engineDo((engine) =>
          engine.resumeSession({ session: closed, replacing: shown }),
        ).pipe(answer)
        const launch = yield* engineDo((engine) =>
          engine.launchRunbook({ launchedFrom: "/work/infra" }),
        )
        yield* Deferred.succeed(held.release, undefined)
        yield* Fiber.join(closing)
        return {
          closed,
          shown,
          resumed,
          switched,
          launch: launch._tag,
          open: (yield* opens).map(({ session }): string => session),
        }
      }),
    )
    expect(found.resumed).toEqual(new SessionBusy({ session: found.closed }))
    expect(found.switched).toEqual(new SessionBusy({ session: found.closed }))
    expect(found.launch).toBe("NothingToResume")
    expect(found.open).toEqual([found.shown])
  })

  for (const kind of ["reset", "switch"] as const)
    it(`lets a session be replaced once a ${kind} of it was interrupted`, async () => {
      const on = machine(FORM)
      const found = await start(
        on,
        Effect.gen(function* () {
          const saved = (yield* open).view.session
          const shown = (yield* open).view.session
          yield* engineDo((engine) => engine.closeSession({ session: saved }))
          const held = makeHold()
          on.database.holding.set("putSession", held)
          const fiber = yield* Effect.forkChild(replacements[kind](shown, saved))
          yield* Deferred.await(held.reached)
          on.database.holding.delete("putSession")
          yield* Fiber.interrupt(fiber)
          const reset = yield* replacements.reset(shown, saved)
          return {
            reset: reset._tag === "Opened" ? reset.session.session : reset._tag,
            open: (yield* opens).map(({ session }): string => session),
          }
        }),
      )
      expect(found.open).toEqual([found.reset])
    })

  for (const [kind, first] of [
    ["reset", "the new one has opened"],
    ["switch", "the new one has opened"],
    ["reset", "the old one's script has stopped"],
    ["switch", "the old one's script has stopped"],
  ] as const)
    it(`leaves one session open when a ${kind} is interrupted after ${first}`, async () => {
      const on = machine(`${FORM}\n\n<Run id="deploy" command="deploy" />`)
      const stopping = makeHold()
      const slowToStop = defineTask({
        ...run,
        run: () =>
          Stream.concat(Stream.make(line("started")), Stream.never).pipe(
            Stream.ensuring(
              Effect.andThen(
                Deferred.succeed(stopping.reached, undefined),
                Deferred.await(stopping.release),
              ),
            ),
          ),
      })
      const found = await start(
        on,
        Effect.gen(function* () {
          const saved = (yield* open).view.session
          const rb = yield* open
          const shown = rb.view.session
          yield* engineDo((engine) => engine.closeSession({ session: saved }))
          yield* rb.trust
          yield* rb.start("deploy")
          yield* eventually(rb.task("deploy"), (task) => (task.log?.lines.length ?? 0) > 0)
          const cancelling = yield* Effect.forkChild(
            engineDo((engine) => engine.cancelBlock({ session: shown, block: blockId("deploy") })),
          )
          yield* Deferred.await(stopping.reached)
          const stopped = Effect.andThen(
            Deferred.succeed(stopping.release, undefined),
            Fiber.join(cancelling),
          )
          const opening = makeHold()
          if (first !== "the new one has opened") on.database.holding.set("putSession", opening)
          const replacing = yield* Effect.forkChild(replacements[kind](shown, saved))
          if (first === "the new one has opened") {
            yield* eventually(opens, (sessions) => sessions.length === 2)
            yield* settle
          } else {
            yield* Deferred.await(opening.reached)
            on.database.holding.delete("putSession")
            yield* stopped
          }
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(replacing), {
            startImmediately: true,
          })
          yield* stopped
          yield* Fiber.join(interrupting)
          return { shown, open: (yield* opens).map(({ session }): string => session) }
        }),
        { registry: { ...REGISTRY, Run: slowToStop } },
      )
      expect(found.open).toHaveLength(1)
      expect(found.open[0] === found.shown).toBe(first !== "the new one has opened")
    })

  for (const kind of ["reset", "switch"] as const)
    it(`lets a session be replaced once a ${kind} of it died reading the runbook`, async () => {
      const on = machine(FORM)
      let broken = false
      const breaking: Machine = {
        ...on,
        fileSystem: Layer.effect(
          FileSystem,
          Effect.gen(function* () {
            const files = yield* FileSystem
            return {
              ...files,
              readFileUpTo: (file: string, maxBytes: number) =>
                broken && file === RUNBOOK
                  ? Effect.sync(() => {
                      throw new Error("the read threw")
                    })
                  : files.readFileUpTo(file, maxBytes),
            }
          }),
        ).pipe(Layer.provide(on.fileSystem)),
      }
      const found = await start(
        breaking,
        Effect.gen(function* () {
          const saved = (yield* open).view.session
          const shown = (yield* open).view.session
          yield* engineDo((engine) => engine.closeSession({ session: saved }))
          broken = true
          const died = yield* Effect.exit(replacements[kind](shown, saved))
          broken = false
          const again = yield* replacements[kind](shown, saved)
          return {
            died: Exit.hasDies(died),
            again: again._tag === "Opened" ? again.session.session : again._tag,
            open: (yield* opens).map(({ session }): string => session),
          }
        }),
      )
      expect(found.died).toBe(true)
      expect(found.open).toEqual([found.again])
    })

  const dyingAt = (on: Machine, call: "session" | "putSession", dies: () => boolean): Machine => ({
    ...on,
    database: {
      ...on.database,
      layer: Layer.effect(
        SessionDatabase,
        Effect.map(SessionDatabase, (database) => ({
          ...database,
          session: (id: string) =>
            call === "session" && dies()
              ? Effect.die(new Error("the read threw"))
              : database.session(id),
          putSession: (row: SessionRow) =>
            call === "putSession" && dies()
              ? Effect.die(new Error("the save threw"))
              : database.putSession(row),
        })),
      ).pipe(Layer.provide(on.database.layer)),
    },
  })

  it("resumes a saved session once a resume of it failed reading its runbook", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const saved = yield* savedSession
        const runbook = on.files[RUNBOOK]!
        delete on.files[RUNBOOK]
        const failed = yield* Effect.flip(
          engineDo((engine) => engine.resumeSession({ session: saved })),
        )
        on.files[RUNBOOK] = runbook
        const again = yield* engineDo((engine) => engine.resumeSession({ session: saved }))
        return { failed: failed._tag, again: again._tag }
      }),
    )
    expect(found).toEqual({ failed: "RunbookUnreadable", again: "Opened" })
  })

  it("resumes a saved session once an open of its runbook that resumed it died saving it", async () => {
    let broken = false
    const on = dyingAt(machine(FORM), "putSession", () => broken)
    const found = await start(
      on,
      Effect.gen(function* () {
        const saved = yield* savedSession
        broken = true
        const died = yield* Effect.exit(engineDo((engine) => engine.openSession({ path: RUNBOOK })))
        broken = false
        const again = yield* engineDo((engine) => engine.resumeSession({ session: saved }))
        return { died: Exit.hasDies(died), again: again._tag }
      }),
    )
    expect(found).toEqual({ died: true, again: "Opened" })
  })

  it("frees the name a new session took once its open died saving it", async () => {
    let broken = false
    const on = dyingAt(machine(FORM), "putSession", () => broken)
    const found = await start(
      on,
      Effect.gen(function* () {
        const { session } = (yield* open).view
        yield* engineDo((engine) => engine.renameSession({ session, name: "first-one" }))
        broken = true
        const died = yield* Effect.exit(engineDo((engine) => engine.openSession({ path: RUNBOOK })))
        broken = false
        const renamed = yield* engineDo((engine) =>
          engine.renameSession({ session, name: "agile-acorn" }),
        )
        return { died: Exit.hasDies(died), renamed: renamed._tag }
      }).pipe(alwaysFirst),
    )
    expect(found).toEqual({ died: true, renamed: "Renamed" })
  })

  it("resumes a saved session once a delete of it died reading it", async () => {
    let broken = false
    const on = dyingAt(machine(FORM), "session", () => broken)
    const found = await start(
      on,
      Effect.gen(function* () {
        const saved = yield* savedSession
        broken = true
        const died = yield* Effect.exit(
          engineDo((engine) => engine.deleteSavedSession({ session: saved })),
        )
        broken = false
        const again = yield* engineDo((engine) => engine.resumeSession({ session: saved }))
        return { died: Exit.hasDies(died), again: again._tag }
      }),
    )
    expect(found).toEqual({ died: true, again: "Opened" })
  })

  it("closes, as the app quits, a session a reset is replacing", async () => {
    const on = machine(FORM)
    const logged: string[] = []
    await start(
      on,
      Effect.gen(function* () {
        const shown = (yield* open).view.session
        yield* Effect.forkChild(
          engineDo((engine) =>
            Stream.runForEach(engine.events({ session: shown }), ({ event }) =>
              Effect.sync(() => logged.push(event._tag)),
            ),
          ),
        )
        const held = makeHold()
        on.database.holding.set("putSession", held)
        yield* Effect.forkChild(engineDo((engine) => engine.resetSession({ session: shown })))
        yield* Deferred.await(held.reached)
        on.database.holding.delete("putSession")
      }),
    )
    expect(logged.at(-1)).toBe("SessionClosed")
  })

  // Pins only that `withReplaced` takes the entry in the step that checks it: with a yield between, both pass.
  it("opens one session for two resets of a session sent at once, before either has yielded", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const shown = (yield* open).view.session
        const outcome = replacements
          .reset(shown, shown)
          .pipe(Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: ({ _tag }) => _tag }))
        const outcomes = yield* Effect.all([outcome, outcome], { concurrency: 2 })
        return { outcomes, open: (yield* opens).length }
      }),
    )
    expect([...found.outcomes].sort()).toEqual(["Opened", "UnknownSession"])
    expect(found.open).toBe(1)
  })

  const onSaved = (saved: SessionId) => {
    const answered = Effect.match({
      onFailure: ({ _tag }: { readonly _tag: string }) => _tag,
      onSuccess: ({ _tag }: { readonly _tag: string }) => _tag,
    })
    return {
      open: engineDo((engine) => engine.openSession({ path: RUNBOOK })).pipe(answered),
      resume: engineDo((engine) => engine.resumeSession({ session: saved })).pipe(answered),
      delete: engineDo((engine) => engine.deleteSavedSession({ session: saved })).pipe(answered),
    }
  }

  const savesOfOneOpen = async () => {
    const on = machine(FORM)
    await leftAlone(on)
    const before = on.database.calls("putSession")
    await start(on, open)
    return on.database.calls("putSession") - before
  }

  for (const first of ["open", "resume", "delete"] as const)
    for (const second of ["open", "resume", "delete"] as const)
      it(`opens each session id at most once for a ${first} and a ${second} of a saved session sent at once, before either has yielded`, async () => {
        const perSession = await savesOfOneOpen()
        const on = machine(FORM)
        const row = await leftAlone(on)
        const before = on.database.calls("putSession")
        const listed = await start(
          on,
          Effect.gen(function* () {
            const commands = onSaved(decodeId(row.id))
            yield* Effect.all([commands[first], commands[second]], { concurrency: 2 })
            return (yield* opens).length
          }),
        )
        expect(on.database.calls("putSession") - before).toBe(perSession * listed)
      })

  const starts: Record<
    "reset" | "open",
    (
      shown: SessionId,
    ) => Effect.Effect<
      OpenResult,
      UnknownSession | SessionBusy | RunbookUnreadable | Forbidden,
      Engine | RunbookReloads | Caller
    >
  > = {
    reset: (shown) => engineDo((engine) => engine.resetSession({ session: shown })),
    open: () => engineDo((engine) => engine.openSession({ path: RUNBOOK })),
  }

  const whileStarting = <A>(
    on: Machine,
    first: "reset" | "open",
    second: (fresh: SessionId) => Effect.Effect<A, never, Engine | RunbookReloads | Caller>,
  ) =>
    start(
      on,
      Effect.gen(function* () {
        const shown = (yield* open).view.session
        const held = makeHold()
        on.database.holding.set("putEvent", held)
        const starting = yield* Effect.forkChild(starts[first](shown))
        yield* Deferred.await(held.reached)
        on.database.holding.delete("putEvent")
        const fresh = decodeId(on.database.sessions().find(({ id }) => id !== shown)!.id)
        const answered = yield* second(fresh)
        yield* Deferred.succeed(held.release, undefined)
        const started = yield* Fiber.join(starting)
        return {
          shown,
          fresh,
          answered,
          started: started._tag === "Opened" ? started.session.session : started._tag,
          open: (yield* opens).map(({ session }): string => session),
        }
      }),
    )

  for (const first of ["reset", "open"] as const) {
    it(`opens a session of its own for an open of the runbook while a${first === "open" ? "nother open" : " reset"} saves its new session`, async () => {
      const found = await whileStarting(machine(FORM), first, () =>
        engineDo((engine) => engine.openSession({ path: RUNBOOK })).pipe(
          Effect.map((result) => (result._tag === "Opened" ? result.session.session : result._tag)),
          Effect.orDie,
        ),
      )
      expect(found.started).toBe(found.fresh)
      expect(found.answered).not.toBe(found.fresh)
      const expected = [found.fresh, found.answered, ...(first === "open" ? [found.shown] : [])]
      expect([...found.open].sort()).toEqual(expected.sort())
    })

    it(`refuses a resume of the new session a${first === "open" ? "n open" : " reset"} is saving, so it opens once`, async () => {
      const found = await whileStarting(machine(FORM), first, (fresh) =>
        engineDo((engine) => engine.resumeSession({ session: fresh })).pipe(
          Effect.match({ onFailure: (error) => error, onSuccess: (result) => result._tag }),
        ),
      )
      expect(found.answered).toEqual(new SessionBusy({ session: found.fresh }))
      expect(found.started).toBe(found.fresh)
      const expected = [found.fresh, ...(first === "open" ? [found.shown] : [])]
      expect([...found.open].sort()).toEqual(expected.sort())
    })

    it(`deletes nothing of the new session a${first === "open" ? "n open" : " reset"} is saving`, async () => {
      const on = machine(FORM)
      const found = await whileStarting(on, first, (fresh) =>
        engineDo((engine) => engine.deleteSavedSession({ session: fresh })).pipe(
          Effect.match({ onFailure: (error) => error, onSuccess: (result) => result._tag }),
        ),
      )
      expect(found.answered).toBe("SessionOpen")
      expect(found.started).toBe(found.fresh)
      expect(on.database.sessions().map(({ id }) => id)).toContain(found.fresh)
    })
  }

  for (const first of ["reset", "switch"] as const)
    it(`refuses a resume of a session a ${first} is replacing, as it closes once that one opened, and closes nothing`, async () => {
      const on = machine(FORM)
      const found = await start(
        on,
        Effect.gen(function* () {
          const saved = (yield* open).view.session
          const other = (yield* open).view.session
          const shown = (yield* open).view.session
          yield* engineDo((engine) => engine.closeSession({ session: saved }))
          const held = makeHold()
          on.database.holding.set("putSession", held)
          const replacing = yield* Effect.forkChild(replacements[first](shown, saved))
          yield* Deferred.await(held.reached)
          on.database.holding.delete("putSession")
          const answer = Effect.match({
            onFailure: (error: unknown) => error,
            onSuccess: (result: ResumeResult) => result._tag,
          })
          const alone = yield* answer(
            engineDo((engine) => engine.resumeSession({ session: shown })),
          )
          const inPlaceOfOther = yield* answer(
            engineDo((engine) => engine.resumeSession({ session: shown, replacing: other })),
          )
          yield* Deferred.succeed(held.release, undefined)
          const replaced = yield* Fiber.join(replacing)
          return {
            shown,
            other,
            alone,
            inPlaceOfOther,
            replaced: replaced._tag === "Opened" ? replaced.session.session : replaced._tag,
            open: (yield* opens).map(({ session }): string => session),
          }
        }),
      )
      expect(found.alone).toEqual(new SessionBusy({ session: found.shown }))
      expect(found.inPlaceOfOther).toEqual(new SessionBusy({ session: found.shown }))
      expect([...found.open].sort()).toEqual([found.other, found.replaced].sort())
    })

  it("deletes a saved session: its folder to the trash, its state for good, and what it saved", async () => {
    const on = machine(FORM)
    const row = await leftAlone(on)
    const trash = trashOn(on)
    const found = await start(
      on,
      Effect.gen(function* () {
        const other = (yield* open).view
        const reset = yield* engineDo((engine) => engine.resetSession({ session: other.session }))
        const openOne = reset._tag === "Opened" ? reset.session.session : other.session
        return {
          refusedOpen: yield* engineDo((engine) => engine.deleteSavedSession({ session: openOne })),
          deleted: yield* engineDo((engine) =>
            engine.deleteSavedSession({ session: other.session }),
          ),
          again: yield* Effect.flip(
            engineDo((engine) => engine.deleteSavedSession({ session: other.session })),
          ),
          openOne,
        }
      }),
      { trash: trash.layer },
    )
    expect(found.refusedOpen).toEqual({ _tag: "SessionOpen" })
    expect(found.deleted).toEqual({ _tag: "Deleted" })
    expect(found.again).toMatchObject({ _tag: "UnknownSession" })
    expect(trash.moved).toEqual([`/work/${row.id}`])
    expect(on.files[`/trash/${row.id}/repo/main.tf`]).toBe("terraform {}")
    expect(Object.keys(on.files).filter((file) => file.startsWith(`/state/${row.id}`))).toEqual([])
    expect(on.database.sessions().map(({ id }) => id)).toEqual([found.openOne])
  })

  it("resumes no saved session while it is being deleted: its runbook opens a new one", async () => {
    const on = machine(FORM)
    const row = await leftAlone(on)
    const id = decodeId(row.id)
    const entered = Effect.runSync(Deferred.make<void>())
    const gate = Effect.runSync(Deferred.make<void>())
    const slow = Layer.succeed(Trash, {
      move: () => Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(gate)),
    })
    const found = await start(
      on,
      Effect.gen(function* () {
        const deleting = yield* Effect.forkChild(
          engineDo((engine) => engine.deleteSavedSession({ session: id })),
        )
        yield* Deferred.await(entered)
        const opened = (yield* open).view.session
        const resumed = yield* Effect.flip(
          engineDo((engine) => engine.resumeSession({ session: id })),
        )
        const again = yield* engineDo((engine) => engine.deleteSavedSession({ session: id }))
        yield* Deferred.succeed(gate, undefined)
        return { opened, resumed, again, deleted: yield* Fiber.join(deleting) }
      }),
      { trash: slow },
    )
    expect(found.opened).not.toBe(row.id)
    expect(found.resumed).toMatchObject({ _tag: "UnknownSession" })
    expect(found.again).toEqual({ _tag: "SessionOpen" })
    expect(found.deleted).toEqual({ _tag: "Deleted" })
    expect(on.database.sessions().map((saved) => saved.id)).toEqual([found.opened])
  })

  it("keeps a saved session whose folder the trash refuses, saying why", async () => {
    const on = machine(FORM)
    const row = await leftAlone(on)
    const deleted = await start(
      on,
      engineDo((engine) => engine.deleteSavedSession({ session: decodeId(row.id) })),
      { trash: trashOn(on, true).layer },
    )
    expect(deleted).toEqual({
      _tag: "NotTrashed",
      message: `The session was kept: its folder /work/${row.id} could not be moved to the trash: The trash is full.`,
    })
    expect(on.database.sessions().map(({ id }) => id)).toEqual([row.id])
    expect(on.files[`/work/${row.id}/repo/main.tf`]).toBe("terraform {}")
    expect(on.files[`/state/${row.id}/cloud/token`]).toBe("tok-SECRET")
  })

  it("fails with SessionsUnreadable, saying why, when the database can't list or find saved sessions, and deletes nothing", async () => {
    const on = machine(FORM)
    const row = await leftAlone(on)
    const id = decodeId(row.id)
    const told = <A, E>(command: Effect.Effect<A, E, Engine | RunbookReloads | Caller>) =>
      Effect.match(command, { onFailure: (error) => error, onSuccess: (answer) => ({ answer }) })
    const found = await start(
      on,
      Effect.gen(function* () {
        on.database.failing.add("recent")
        on.database.failing.add("session")
        return {
          listed: yield* told(list),
          deleted: yield* told(engineDo((engine) => engine.deleteSavedSession({ session: id }))),
          resumed: yield* told(engineDo((engine) => engine.resumeSession({ session: id }))),
        }
      }),
      { trash: trashOn(on).layer },
    )
    const tagOf = (answer: object) => ("_tag" in answer ? answer._tag : answer)
    expect({
      listed: tagOf(found.listed),
      deleted: tagOf(found.deleted),
      resumed: tagOf(found.resumed),
    }).toEqual({
      listed: "SessionsUnreadable",
      deleted: "SessionsUnreadable",
      resumed: "SessionsUnreadable",
    })
    for (const error of Object.values(found)) expect(error).toBeInstanceOf(SessionsUnreadable)
    expect(on.database.sessions().map((saved) => saved.id)).toEqual([row.id])
    expect(on.files[`/work/${row.id}/repo/main.tf`]).toBe("terraform {}")
  })
})

/** Interrupts the first fiber at its stepth step: it yields there and the interrupt finds it waiting. */
class InterruptAt extends Scheduler.MixedScheduler {
  private readonly step: number
  private fiber: Fiber.Fiber<unknown, unknown> | undefined
  private steps = 0
  reached = false
  constructor(step: number) {
    super()
    this.step = step
  }
  override shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
    this.fiber ??= fiber
    if (fiber !== this.fiber || ++this.steps !== this.step) return super.shouldYield(fiber)
    this.reached = true
    queueMicrotask(() => fiber.interruptUnsafe())
    return true
  }
}

describe("a command interrupted at any step", () => {
  const engineDo = <A, E>(use: (engine: Engine["Service"]) => Effect.Effect<A, E, Caller>) =>
    Effect.flatMap(Engine, use)
  const tagOf = <A extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.match(effect, { onFailure: ({ _tag }): string => _tag, onSuccess: ({ _tag }) => _tag })

  const atEachStep = async <P>(
    setUp: Effect.Effect<P, unknown, Engine | RunbookReloads | Caller>,
    command: (prepared: P) => Effect.Effect<unknown, unknown, Engine | RunbookReloads | Caller>,
    after: (
      prepared: P,
      on: Machine,
    ) => Effect.Effect<string, unknown, Engine | RunbookReloads | Caller>,
  ) => {
    const found: Array<{ readonly step: number; readonly answer: string }> = []
    for (let step = 1; ; step++) {
      const on = machine(FORM)
      const scheduler = new InterruptAt(step)
      const answer = await start(
        on,
        Effect.gen(function* () {
          const prepared = yield* setUp
          const sent = yield* Effect.forkChild(
            Effect.provideService(command(prepared), Scheduler.Scheduler, scheduler),
          )
          yield* Fiber.await(sent)
          return yield* after(prepared, on)
        }).pipe(alwaysFirst),
      )
      if (!scheduler.reached) return found
      found.push({ step, answer })
    }
  }

  const expectOnly = (
    found: ReadonlyArray<{ readonly step: number; readonly answer: string }>,
    answers: ReadonlyArray<string>,
  ) => {
    expect(found.filter(({ answer }) => !answers.includes(answer))).toEqual([])
    expect(new Set(found.map(({ answer }) => answer))).toEqual(new Set(answers))
  }

  it("leaves a saved session to resume however a resume of it is interrupted", async () => {
    const found = await atEachStep(
      savedSession,
      (saved) => engineDo((engine) => engine.resumeSession({ session: saved })),
      (saved) => tagOf(engineDo((engine) => engine.resumeSession({ session: saved }))),
    )
    expectOnly(found, ["Opened"])
  })

  it("leaves a saved session to resume however an open of its runbook that resumes it is interrupted", async () => {
    const found = await atEachStep(
      savedSession,
      () => engineDo((engine) => engine.openSession({ path: RUNBOOK })),
      (saved) => tagOf(engineDo((engine) => engine.resumeSession({ session: saved }))),
    )
    expectOnly(found, ["Opened"])
  })

  it("leaves a saved session to resume however a delete of it is interrupted, unless it got to delete it", async () => {
    const found = await atEachStep(
      savedSession,
      (saved) => engineDo((engine) => engine.deleteSavedSession({ session: saved })),
      (saved, on) =>
        Effect.map(
          tagOf(engineDo((engine) => engine.resumeSession({ session: saved }))),
          (answer) =>
            `${on.database.sessions().some(({ id }) => id === saved) ? "saved" : "deleted"}: ${answer}`,
        ),
    )
    expectOnly(found, ["saved: Opened", "deleted: UnknownSession"])
  })

  it("leaves the name a new session would have had free however its open is interrupted", async () => {
    const found = await atEachStep(
      Effect.gen(function* () {
        const { session } = (yield* open).view
        yield* engineDo((engine) => engine.renameSession({ session, name: "first-one" }))
        return session
      }),
      () => engineDo((engine) => engine.openSession({ path: RUNBOOK })),
      (first, on) =>
        Effect.gen(function* () {
          const opened = yield* engineDo((engine) => engine.listSessions)
          const named: ReadonlyArray<string> = [...opened, ...on.database.sessions()].map(
            ({ name }) => name,
          )
          const renamed = yield* engineDo((engine) =>
            engine.renameSession({ session: first, name: "agile-acorn" }),
          )
          return `${named.includes("agile-acorn") ? "taken" : "free"}: ${renamed._tag}`
        }),
    )
    expectOnly(found, ["free: Renamed", "taken: NameTaken"])
  })
})

describe("an open session's folder", () => {
  const folderOf = (session: SessionId) =>
    Effect.flatMap(Engine, (engine) => engine.getSessionFolder({ session }))

  it("is its own, named after its id, the same when it is resumed, and none once it closes", async () => {
    const on = machine(FORM)
    const first = await start(
      on,
      Effect.gen(function* () {
        const { view } = yield* open
        return { session: view.session, folder: yield* folderOf(view.session) }
      }),
    )
    expect(first.folder).toEqual({ folder: `/work/${first.session}` })
    const again = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const folder = yield* folderOf(rb.view.session)
        yield* rb.close
        return {
          session: rb.view.session,
          folder,
          closed: yield* Effect.flip(folderOf(rb.view.session)),
        }
      }),
    )
    expect(again.session).toBe(first.session)
    expect(again.folder).toEqual(first.folder)
    expect(again.closed).toEqual(new UnknownSession({ session: first.session }))
  })
})

describe("a launch", () => {
  const OTHER_RUNBOOK = "/rb/other/runbook.mdx"
  const launch = (payload: Parameters<Engine["Service"]["launchRunbook"]>[0]) =>
    Effect.flatMap(Engine, (engine) => engine.launchRunbook(payload))
  const sessionOf = (result: LaunchResult) =>
    result._tag === "Opened" ? result.session.session : result._tag
  const launched = (payload: Parameters<Engine["Service"]["launchRunbook"]>[0]) =>
    Effect.flatMap(launch(payload), (result) =>
      result._tag === "Opened"
        ? Effect.succeed(result.session)
        : Effect.die(new Error(`The launch answered ${result._tag}.`)),
    )
  const foldersOf = (on: Machine) =>
    Object.fromEntries(
      on.database.sessions().map(({ id, launchedFrom }) => [id, Option.getOrNull(launchedFrom)]),
    )
  const holdingExists = (on: Machine, hold: Hold): Machine => ({
    ...on,
    fileSystem: Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const files = yield* FileSystem
        let waiting = true
        return {
          ...files,
          exists: (file: string) =>
            Effect.suspend(() => {
              if (!waiting || file !== RUNBOOK) return files.exists(file)
              waiting = false
              return Deferred.succeed(hold.reached, undefined).pipe(
                Effect.andThen(Deferred.await(hold.release)),
                Effect.andThen(files.exists(file)),
              )
            }),
        }
      }),
    ).pipe(Layer.provide(on.fileSystem)),
  })
  it("with no runbook, resumes the session last used of those launched from its folder, of any runbook, or of all with none", async () => {
    const on = machine(FORM, { [OTHER_RUNBOOK]: FORM })
    const infra = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* launched({ path: RUNBOOK, launchedFrom: "/work/infra" })
        yield* Effect.flatMap(Engine, (engine) =>
          engine.setValues({ session, block: blockId("form"), values: { region: "eu-west-1" } }),
        )
        return session
      }),
    )
    const app = await start(
      on,
      Effect.map(
        launched({ path: OTHER_RUNBOOK, launchedFrom: "/work/app" }),
        (view) => view.session,
      ),
    )
    const found = await start(
      on,
      Effect.gen(function* () {
        const first = sessionOf(yield* launch({ launchedFrom: "/work/infra" }))
        const form = yield* Effect.flatMap(Engine, (engine) =>
          engine.getBlock({ session: infra, block: blockId("form"), logLimit: 10 }),
        )
        return {
          first,
          region: valuesOf(asForm(form).fields).region,
          app: sessionOf(yield* launch({ launchedFrom: "/work/app" })),
          again: sessionOf(yield* launch({ launchedFrom: "/work/infra" })),
          anywhere: sessionOf(yield* launch({})),
          nowhere: sessionOf(yield* launch({ launchedFrom: "/work/nowhere" })),
          open: (yield* Effect.flatMap(Engine, (engine) => engine.listSessions)).length,
        }
      }),
    )
    expect(found).toEqual({
      first: infra,
      region: { _tag: "Shown", value: "eu-west-1" },
      app,
      again: infra,
      anywhere: app,
      nowhere: "NothingToResume",
      open: 2,
    })
    expect(foldersOf(on)).toEqual({ [infra]: "/work/infra", [app]: "/work/app" })
  })

  it("opens the runbook a launch names, though its folder last launched another, which keeps its session", async () => {
    const on = machine(FORM, { [OTHER_RUNBOOK]: FORM })
    const from = (path: string) =>
      start(
        on,
        Effect.map(launched({ path, launchedFrom: "/work/infra" }), (view) => view.session),
      )
    const first = await from(RUNBOOK)
    const other = await from(OTHER_RUNBOOK)
    expect(on.database.sessions().find(({ id }) => id === other)?.runbook).toBe(OTHER_RUNBOOK)
    expect(await from(RUNBOOK)).toBe(first)
  })

  it("with no runbook, shows the folder's session when it is open behind others", async () => {
    const found = await start(
      machine(FORM),
      Effect.gen(function* () {
        const a = (yield* launched({ path: RUNBOOK, launchedFrom: "/work/infra" })).session
        yield* open
        yield* open
        const again = sessionOf(yield* launch({ launchedFrom: "/work/infra" }))
        const sessions = yield* Effect.flatMap(Engine, (engine) => engine.listSessions)
        return { a, again, shown: shownSession(sessions)?.session, open: sessions.length }
      }),
    )
    expect(found).toEqual({ a: found.a, again: found.a, shown: found.a, open: 3 })
  })

  it("records the folder each launch opens a runbook from, kept when one opens it from none, and taken over by a reset", async () => {
    const on = machine(FORM)
    const first = await start(
      on,
      Effect.map(launched({ path: RUNBOOK, launchedFrom: "/work/infra" }), (view) => view.session),
    )
    await start(on, open)
    expect(foldersOf(on)).toEqual({ [first]: "/work/infra" })
    const found = await start(
      on,
      Effect.gen(function* () {
        const moved = (yield* launched({ path: RUNBOOK, launchedFrom: "/work/app" })).session
        const fromInfra = sessionOf(yield* launch({ launchedFrom: "/work/infra" }))
        const reset = yield* Effect.flatMap(Engine, (engine) =>
          engine.resetSession({ session: moved }),
        )
        if (reset._tag !== "Opened") throw new Error("The reset opened nothing.")
        return { moved, fromInfra, reset: reset.session.session }
      }),
    )
    expect(found.moved).toBe(first)
    expect(found.fromInfra).toBe("NothingToResume")
    expect(foldersOf(on)).toEqual({ [first]: "/work/app", [found.reset]: "/work/app" })
    expect(await start(on, Effect.map(launch({ launchedFrom: "/work/app" }), sessionOf))).toBe(
      found.reset,
    )
  })

  const listed = Effect.map(
    Effect.flatMap(Engine, (engine) => engine.listSessions),
    (sessions) => sessions.map(({ session, path }) => [session, path] as const),
  )
  const regionOf = (session: SessionId) =>
    Effect.map(
      Effect.flatMap(Engine, (engine) =>
        engine.getBlock({ session, block: blockId("form"), logLimit: 10 }),
      ),
      (form) => valuesOf(asForm(form).fields).region,
    )
  const setRegion = (session: SessionId, region: string) =>
    Effect.flatMap(Engine, (engine) =>
      engine.setValues({ session, block: blockId("form"), values: { region } }),
    )

  const check = (payload: Parameters<Engine["Service"]["checkLaunch"]>[0]) =>
    Effect.flatMap(Engine, (engine) => engine.checkLaunch(payload))
  const kept = (on: Machine, recents: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      return {
        open: yield* engine.listSessions,
        saved: yield* engine.listSavedSessions({}),
        rows: on.database.sessions(),
        recents: [...recents],
      }
    })

  it("checks a launch of a runbook that is not open: it would open anew, with errors it is invalid, a missing file is unreadable, and nothing changes", async () => {
    const BROKEN = "/rb/broken/runbook.mdx"
    const on = machine(FORM, {
      [OTHER_RUNBOOK]: FORM,
      [BROKEN]: `<Run id="${"n".repeat(101)}" />`,
    })
    await start(on, launched({ path: OTHER_RUNBOOK }))
    const recents: string[] = []
    const found = await start(
      on,
      Effect.gen(function* () {
        yield* launched({ path: RUNBOOK })
        const before = yield* kept(on, recents)
        const fresh = yield* check({ path: OTHER_RUNBOOK })
        const invalid = yield* check({ path: BROKEN })
        const missing = yield* Effect.flip(check({ path: "/rb/gone/runbook.mdx" }))
        const after = yield* kept(on, recents)
        return { before, after, fresh, invalid, missing, launch: yield* launch({ path: BROKEN }) }
      }),
      { recents },
    )
    expect(found.fresh).toEqual({ _tag: "WouldOpen" })
    expect(found.invalid._tag).toBe("Invalid")
    expect<unknown>(found.launch).toEqual(found.invalid)
    expect(found.missing._tag).toBe("RunbookUnreadable")
    expect(found.after).toEqual(found.before)
  })

  it("checks a launch of a runbook open behind another, by its path or its remote source: it names that session and shows it no sooner", async () => {
    const CLONE_A = "/rb/clone-a/runbook.mdx"
    const CLONE_B = "/rb/clone-b/runbook.mdx"
    const SOURCE = "https://github.com/acme/runbooks/tree/main/rb"
    const on = machine(FORM, { [OTHER_RUNBOOK]: FORM, [CLONE_A]: FORM, [CLONE_B]: FORM })
    const recents: string[] = []
    const found = await start(
      on,
      Effect.gen(function* () {
        const byPath = (yield* launched({ path: RUNBOOK })).session
        const bySource = (yield* launched({ path: CLONE_A, remote: SOURCE })).session
        yield* launched({ path: OTHER_RUNBOOK })
        const before = yield* kept(on, recents)
        const answers = [
          yield* check({ path: RUNBOOK }),
          yield* check({ path: CLONE_B, remote: SOURCE }),
        ]
        const after = yield* kept(on, recents)
        return { byPath, bySource, answers, before, after }
      }),
      { recents },
    )
    expect(found.answers).toEqual([
      { _tag: "WouldOpen", session: found.byPath },
      { _tag: "WouldOpen", session: found.bySource },
    ])
    expect(found.after).toEqual(found.before)
  })

  it("keeps no remote source for a clone it only checks: opening the clone's path lists it in the recents", async () => {
    const recents: string[] = []
    await start(
      machine(FORM),
      Effect.gen(function* () {
        yield* check({ path: RUNBOOK, remote: "https://github.com/acme/runbooks" })
        yield* launched({ path: RUNBOOK })
      }),
      { recents },
    )
    expect(recents).toEqual([RUNBOOK])
  })

  it("checks a launch of an open runbook whose file has changed on disk: it would open anew", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        yield* launched({ path: RUNBOOK })
        on.files[RUNBOOK] = FORM_AND_DEPLOY
        return yield* check({ path: RUNBOOK })
      }),
    )
    expect(found).toEqual({ _tag: "WouldOpen" })
  })

  it("answers the session its runbook is open in, as it is, when a launch names the runbook again: no other session opens", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* launched({ path: RUNBOOK, launchedFrom: "/work/infra" })).session
        yield* setRegion(first, "eu-west-1")
        const again = (yield* launched({ path: RUNBOOK, launchedFrom: "/work/app" })).session
        return { first, again, region: yield* regionOf(again), open: yield* listed }
      }),
    )
    expect(found.again).toBe(found.first)
    expect(found.region).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(found.open).toEqual([[found.first, RUNBOOK]])
  })

  it("answers the session of a runbook open but not shown, as it is, and lists it last so the window shows it", async () => {
    const on = machine(FORM, { [OTHER_RUNBOOK]: FORM })
    const found = await start(
      on,
      Effect.gen(function* () {
        const hidden = (yield* launched({ path: RUNBOOK })).session
        yield* setRegion(hidden, "eu-west-1")
        const beside = (yield* launched({ path: OTHER_RUNBOOK })).session
        const shownBefore = shownSession(yield* (yield* Engine).listSessions)?.session
        const answered = (yield* launched({ path: RUNBOOK })).session
        return {
          hidden,
          beside,
          shownBefore,
          answered,
          region: yield* regionOf(answered),
          open: yield* listed,
          shownAfter: shownSession(yield* (yield* Engine).listSessions)?.session,
        }
      }),
    )
    expect(found.shownBefore).toBe(found.beside)
    expect(found.answered).toBe(found.hidden)
    expect(found.region).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(found.open).toEqual([
      [found.beside, OTHER_RUNBOOK],
      [found.hidden, RUNBOOK],
    ])
    expect(found.shownAfter).toBe(found.hidden)
  })

  it("answers the open session of the remote source a launch's clone was made of, wherever the clone is, and opens another for another source", async () => {
    const CLONE_A = "/rb/clone-a/runbook.mdx"
    const CLONE_B = "/rb/clone-b/runbook.mdx"
    const CLONE_C = "/rb/clone-c/runbook.mdx"
    const SOURCE = "https://github.com/acme/runbooks/tree/main/rb"
    const on = machine(FORM, { [CLONE_A]: FORM, [CLONE_B]: FORM, [CLONE_C]: FORM })
    const found = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* launched({ path: CLONE_A, remote: SOURCE })).session
        yield* setRegion(first, "eu-west-1")
        const again = (yield* launched({ path: CLONE_B, remote: SOURCE })).session
        const other = (yield* launched({ path: CLONE_C, remote: `${SOURCE}2` })).session
        return { first, again, other, region: yield* regionOf(again), open: yield* listed }
      }),
    )
    expect(found.again).toBe(found.first)
    expect(found.region).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(found.other).not.toBe(found.first)
    expect(found.open).toEqual([
      [found.first, CLONE_A],
      [found.other, CLONE_C],
    ])
  })

  it("opens a new session when the one its runbook is open in is finished, as a run that finished it asks", async () => {
    const on = machine(`${FORM}\n\n<Wrap id="done" />`)
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* launched({ path: RUNBOOK })
        const finished = view.session
        yield* engine.trustSession({ session: finished, hash: view.trust.hash })
        yield* engine.runBlock({ session: finished, block: blockId("done") })
        yield* engine.waitForBlock({
          session: finished,
          block: blockId("done"),
          timeoutMillis: 5_000,
        })
        const next = (yield* launched({ path: RUNBOOK })).session
        return { finished, next, open: yield* listed }
      }),
    )
    expect(found.next).not.toBe(found.finished)
    expect(found.open).toEqual([
      [found.finished, RUNBOOK],
      [found.next, RUNBOOK],
    ])
  })

  it("opens a session of its own beside one an agent has open, which is not the window's to take over, and answers that one after", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const agents = yield* engine
          .openSession({ path: RUNBOOK })
          .pipe(Effect.provideService(Caller, { origin: "agent" }))
        if (agents._tag !== "Opened") throw new Error("The agent's open failed.")
        const person = (yield* launched({ path: RUNBOOK })).session
        const again = (yield* launched({ path: RUNBOOK })).session
        return { agents: agents.session.session, person, again, open: yield* listed }
      }),
    )
    expect(found.person).not.toBe(found.agents)
    expect(found.again).toBe(found.person)
    expect(found.open).toEqual([
      [found.agents, RUNBOOK],
      [found.person, RUNBOOK],
    ])
  })

  it("opens a session of the file as it is now, untrusted, when it changed since the open session read it, and leaves that session as it was", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const first = yield* launched({ path: RUNBOOK })
        yield* engine.trustSession({ session: first.session, hash: first.trust.hash })
        on.files[RUNBOOK] = FORM_AND_DEPLOY
        const again = yield* launched({ path: RUNBOOK })
        return {
          first: first.session,
          again,
          kept: yield* engine.getSession({ session: first.session }),
          open: yield* listed,
        }
      }),
    )
    expect(found.again.session).not.toBe(found.first)
    expect(found.again.blocks.map(({ block }) => block)).toEqual([
      blockId("form"),
      blockId("deploy"),
    ])
    expect(found.again.trust.trusted).toBe(false)
    expect(found.kept.blocks.map(({ block }) => block)).toEqual([blockId("form")])
    expect(found.kept.trust.trusted).toBe(true)
    expect(found.open).toEqual([
      [found.first, RUNBOOK],
      [found.again.session, RUNBOOK],
    ])
  })

  it("answers, of the sessions open on the runbook, the last listed that holds the file as it is now, and an unchanged file answers the session it was opened in", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* launched({ path: RUNBOOK })).session
        const unchanged = (yield* launched({ path: RUNBOOK })).session
        on.files[RUNBOOK] = FORM_AND_DEPLOY
        const second = (yield* launched({ path: RUNBOOK })).session
        const changed = (yield* launched({ path: RUNBOOK })).session
        on.files[RUNBOOK] = FORM
        const restored = (yield* launched({ path: RUNBOOK })).session
        return { first, unchanged, second, changed, restored, open: yield* listed }
      }),
    )
    expect(found.unchanged).toBe(found.first)
    expect(found.second).not.toBe(found.first)
    expect(found.changed).toBe(found.second)
    expect(found.restored).toBe(found.first)
    expect(found.open).toEqual([
      [found.second, RUNBOOK],
      [found.first, RUNBOOK],
    ])
  })

  it("opens another session when a file written over the runbook's path is another runbook, and when the file has errors, or is gone, says why as an open does", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* launched({ path: RUNBOOK })).session
        on.files[RUNBOOK] = '<Run id="deploy" command="deploy" />'
        const written = (yield* launched({ path: RUNBOOK })).session
        on.files[RUNBOOK] = "<Nothing id="
        const invalid = yield* launch({ path: RUNBOOK })
        delete on.files[RUNBOOK]
        const gone = yield* Effect.flip(launch({ path: RUNBOOK }))
        return { first, written, invalid: invalid._tag, gone: gone._tag, open: yield* listed }
      }),
    )
    expect(found.written).not.toBe(found.first)
    expect(found.invalid).toBe("Invalid")
    expect(found.gone).toBe("RunbookUnreadable")
    expect(found.open).toEqual([
      [found.first, RUNBOOK],
      [found.written, RUNBOOK],
    ])
  })

  it("opens another session when a file a block of the runbook names changed, as the runbook's own text did", async () => {
    const on = machine('<Run id="deploy" command="deploy" path="deploy.sh" />', {
      "/rb/deploy.sh": "echo 1",
    })
    const found = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* launched({ path: RUNBOOK })).session
        const unchanged = (yield* launched({ path: RUNBOOK })).session
        on.files["/rb/deploy.sh"] = "echo 2"
        const changed = (yield* launched({ path: RUNBOOK })).session
        return { first, unchanged, changed }
      }),
    )
    expect(found.unchanged).toBe(found.first)
    expect(found.changed).not.toBe(found.first)
  })

  it("answers the open session of a remote source only when the new clone holds the runbook that session holds", async () => {
    const CLONE_A = "/rb/clone-a/runbook.mdx"
    const CLONE_B = "/rb/clone-b/runbook.mdx"
    const CLONE_C = "/rb/clone-c/runbook.mdx"
    const SOURCE = "https://github.com/acme/runbooks/tree/main/rb"
    const on = machine(FORM, { [CLONE_A]: FORM, [CLONE_B]: FORM_AND_DEPLOY, [CLONE_C]: FORM })
    const found = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* launched({ path: CLONE_A, remote: SOURCE })).session
        const moved = (yield* launched({ path: CLONE_B, remote: SOURCE })).session
        const same = (yield* launched({ path: CLONE_C, remote: SOURCE })).session
        return { first, moved, same, open: yield* listed }
      }),
    )
    expect(found.moved).not.toBe(found.first)
    expect(found.same).toBe(found.first)
    expect(found.open).toEqual([
      [found.moved, CLONE_B],
      [found.first, CLONE_A],
    ])
  })

  it("answers the later listed of two sessions a person has open of the runbook", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const opened = Effect.flatMap(engine.openSession({ path: RUNBOOK }), (result) =>
          result._tag === "Opened"
            ? Effect.succeed(result.session.session)
            : Effect.die(new Error("The open failed.")),
        )
        const first = yield* opened
        const second = yield* opened
        const answered = (yield* launched({ path: RUNBOOK })).session
        return { first, second, answered, open: yield* listed }
      }),
    )
    expect(found.second).not.toBe(found.first)
    expect(found.answered).toBe(found.second)
    expect(found.open).toEqual([
      [found.first, RUNBOOK],
      [found.second, RUNBOOK],
    ])
  })

  it("opens a session of its own beside one that is closing, which no launch answers", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const closed = (yield* launched({ path: RUNBOOK })).session
        const held = makeHold()
        on.database.holding.set("putSession", held)
        const closing = yield* Effect.forkChild(engine.closeSession({ session: closed }))
        yield* Deferred.await(held.reached)
        on.database.holding.delete("putSession")
        const next = (yield* launched({ path: RUNBOOK })).session
        yield* Deferred.succeed(held.release, undefined)
        yield* Fiber.join(closing)
        return { closed, next, open: yield* listed }
      }),
    )
    expect(found.next).not.toBe(found.closed)
    expect(found.open).toEqual([[found.next, RUNBOOK]])
  })

  it("treats runbooks whose paths differ only by letter case as two runbooks", async () => {
    const UPPER = "/rb/A.mdx"
    const LOWER = "/rb/a.mdx"
    const on = machine(FORM, { [UPPER]: FORM, [LOWER]: FORM })
    const found = await start(
      on,
      Effect.gen(function* () {
        const upper = (yield* launched({ path: UPPER })).session
        const lower = (yield* launched({ path: LOWER })).session
        const upperAgain = (yield* launched({ path: UPPER })).session
        const lowerAgain = (yield* launched({ path: LOWER })).session
        return { upper, lower, upperAgain, lowerAgain, open: yield* listed }
      }),
    )
    expect(found.lower).not.toBe(found.upper)
    expect(found.upperAgain).toBe(found.upper)
    expect(found.lowerAgain).toBe(found.lower)
    expect(found.open).toEqual([
      [found.upper, UPPER],
      [found.lower, LOWER],
    ])
  })

  it("opens a finished session's runbook in a new session, and an agent's open one's in another, taking over neither", async () => {
    const on = machine(`${FORM}\n\n<Wrap id="done" />`)
    const finished = await start(
      on,
      Effect.gen(function* () {
        const view = yield* launched({ path: RUNBOOK, launchedFrom: "/work/infra" })
        const { session } = view
        const engine = yield* Engine
        yield* engine.trustSession({ session, hash: view.trust.hash })
        yield* engine.runBlock({ session, block: blockId("done") })
        yield* engine.waitForBlock({ session, block: blockId("done"), timeoutMillis: 5_000 })
        return session
      }),
    )
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const after = yield* launched({ launchedFrom: "/work/infra" })
        const started = after.session
        yield* engine.closeSession({ session: started })
        const agents = yield* engine
          .openSession({ path: RUNBOOK })
          .pipe(Effect.provideService(Caller, { origin: "agent" }))
        const taken = agents._tag === "Opened" ? agents.session.session : undefined
        const beside = (yield* launched({ launchedFrom: "/work/infra" })).session
        return {
          started,
          previous: after.previousFinished?.name,
          taken,
          beside,
          open: (yield* engine.listSessions).map(({ session, openedBy }) => [session, openedBy]),
        }
      }),
    )
    expect(found.started).not.toBe(finished)
    expect<string | undefined>(found.previous).toBe(
      on.database.sessions().find(({ id }) => id === finished)?.name,
    )
    expect(found.taken).toBe(found.started)
    expect(found.beside).not.toBe(found.started)
    expect(found.beside).not.toBe(finished)
    expect(found.open).toEqual([
      [found.started, "agent"],
      [found.beside, "person"],
    ])
  })

  it("leaves a session an agent opens while the launch looks for its runbook to the agent, and opens none", async () => {
    const on = machine(FORM)
    const saved = await start(
      on,
      Effect.map(launched({ path: RUNBOOK, launchedFrom: "/work/infra" }), (view) => view.session),
    )
    const hold = makeHold()
    const found = await start(
      holdingExists(on, hold),
      Effect.gen(function* () {
        const engine = yield* Engine
        const launching = yield* Effect.forkChild(launch({ launchedFrom: "/work/infra" }))
        yield* Deferred.await(hold.reached)
        const agents = yield* engine
          .openSession({ path: RUNBOOK })
          .pipe(Effect.provideService(Caller, { origin: "agent" }))
        yield* Deferred.succeed(hold.release, undefined)
        const answer = yield* Fiber.join(launching)
        return {
          agents: agents._tag === "Opened" ? agents.session.session : agents._tag,
          launch: sessionOf(answer),
          open: (yield* engine.listSessions).map(({ session, openedBy }) => [session, openedBy]),
        }
      }),
    )
    expect(found).toEqual({ agents: saved, launch: "NothingToResume", open: [[saved, "agent"]] })
  })

  it("resumes neither the session a reset is replacing, which closes once the reset's opened, nor the one the reset is opening", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const shown = (yield* launched({ path: RUNBOOK, launchedFrom: "/work/infra" })).session
        const savingRow = makeHold()
        const savingEvent = makeHold()
        on.database.holding.set("putSession", savingRow)
        const resetting = yield* Effect.forkChild(engine.resetSession({ session: shown }))
        yield* Deferred.await(savingRow.reached)
        on.database.holding.delete("putSession")
        const whileReplaced = sessionOf(yield* launch({ launchedFrom: "/work/infra" }))
        on.database.holding.set("putEvent", savingEvent)
        yield* Deferred.succeed(savingRow.release, undefined)
        yield* Deferred.await(savingEvent.reached)
        on.database.holding.delete("putEvent")
        const whileOpening = sessionOf(yield* launch({ launchedFrom: "/work/infra" }))
        yield* Deferred.succeed(savingEvent.release, undefined)
        const reset = yield* Fiber.join(resetting)
        return {
          whileReplaced,
          whileOpening,
          reset: reset._tag === "Opened" ? reset.session.session : reset._tag,
          open: (yield* engine.listSessions).map(({ session }): string => session),
        }
      }),
    )
    expect(found.whileReplaced).toBe("NothingToResume")
    expect(found.whileOpening).toBe("NothingToResume")
    expect(found.open).toEqual([found.reset])
  })

  it("shows the welcome screen when the session's runbook is gone, or the database can't say, warning why", async () => {
    const on = machine(FORM)
    const first = await start(
      on,
      Effect.map(launched({ path: RUNBOOK, launchedFrom: "/work/infra" }), (view) => view.session),
    )
    const runbook = on.files[RUNBOOK]!
    delete on.files[RUNBOOK]
    const gone = await start(on, Effect.map(launch({ launchedFrom: "/work/infra" }), sessionOf))
    on.files[RUNBOOK] = runbook
    const failed = await start(
      on,
      Effect.gen(function* () {
        on.database.failing.add("lastLaunchedFrom")
        on.database.failing.add("recent")
        const fromFolder = yield* warned(
          Effect.map(launch({ launchedFrom: "/work/infra" }), sessionOf),
        )
        const fromNone = yield* warned(Effect.map(launch({}), sessionOf))
        on.database.failing.clear()
        on.database.failing.add("session")
        const unread = yield* warned(Effect.map(launch({ launchedFrom: "/work/infra" }), sessionOf))
        on.database.failing.clear()
        return { fromFolder, fromNone, unread }
      }),
    )
    expect(gone).toBe("NothingToResume")
    expect(failed).toEqual({
      fromFolder: {
        result: "NothingToResume",
        warnings: ["The session store could not lastLaunchedFrom: disk error"],
      },
      fromNone: {
        result: "NothingToResume",
        warnings: ["The session store could not recent: disk error"],
      },
      unread: {
        result: "NothingToResume",
        warnings: ["The session store could not session: disk error"],
      },
    })
    expect(await start(on, Effect.map(launch({ launchedFrom: "/work/infra" }), sessionOf))).toBe(
      first,
    )
  })
})

describe("a finished session", () => {
  const getSession = (session: Parameters<Engine["Service"]["getSession"]>[0]["session"]) =>
    Effect.flatMap(Engine, (engine) => engine.getSession({ session }))

  it("is not resumed: the next open starts a new session, told when it finished, and the open after resumes that one", async () => {
    const on = machine(`${FORM}\n\n<Wrap id="done" />`)
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("done")
        return yield* getSession(rb.view.session)
      }),
    )
    const finished = first.finished
    expect(finished?.block).toBe(blockId("done"))
    expect(on.database.sessions().map((row) => row.finishedAt)).toEqual([
      Option.some(DateTime.toEpochMillis(finished!.at)),
    ])

    const second = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, form: yield* rb.form("form"), done: yield* rb.status("done") }
      }),
    )
    expect(second.view.session).not.toBe(first.session)
    expect(second.view.previousFinished).toEqual({ at: finished!.at, name: first.name })
    expect(second.view.name).not.toBe(first.name)
    expect(second.view.resumed).toBeUndefined()
    expect(second.view.finished).toBeUndefined()
    expect(second.view.trust.trusted).toBe(false)
    expect(valuesOf(second.form.fields).region).toBeUndefined()
    expect(second.done).toEqual(UNTRUSTED)

    const third = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(third.session).toBe(second.view.session)
    expect(third.resumed).toBeDefined()
    expect(third.previousFinished).toBeUndefined()
  })

  it("is not one that warned: the next open resumes it, warning and all", async () => {
    const on = machine('<Wrap id="done" command="warns" />')
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("done")
        return rb.view.session
      }),
    )
    expect(on.database.sessions().map((row) => row.finishedAt)).toEqual([Option.none()])
    const again = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return { view: rb.view, done: yield* rb.status("done") }
      }),
    )
    expect(again.view.session).toBe(first)
    expect(again.view.resumed?.problems).toEqual([])
    expect(again.view.previousFinished).toBeUndefined()
    expect(again.done).toEqual({ _tag: "Done", outcome: "warning" })
  })

  it("keeps the exit code that made a run a warning, which the window explains", async () => {
    const on = machine('<Wrap id="done" command="exits2" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("done")
      }),
    )
    const again = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return yield* rb.task("done")
      }),
    )
    expect(again.status).toEqual({ _tag: "Done", outcome: "warning", exitCode: 2 })
    expect(again.log?.lines.map(({ text }) => text)).toEqual(["starting"])
  })

  it("keeps the mark of a run that warned of something optional only", async () => {
    const on = machine('<Wrap id="done" command="lacksOptional" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("done")
      }),
    )
    const again = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return yield* rb.status("done")
      }),
    )
    expect(again).toEqual({ _tag: "Done", outcome: "warning", optional: true })
  })
})

const GIT_WHO: Identity = {
  principal: "octocat",
  kind: "user",
  method: "token",
  targets: { host: { id: "github.com", name: "GitHub" } },
}
const GIT_HOSTS = [
  { id: "github.com", name: "GitHub" },
  { id: "gitlab.com", name: "GitLab" },
]
const gitForm = (): ScriptedProvider => ({
  info: {
    methods: [
      {
        name: "token",
        label: "Token",
        fields: [{ name: "token", label: "Token", required: true, secret: true }],
      },
    ],
    levels: [
      {
        name: "host",
        label: "Host",
        chosen: "beforeSignIn",
        typed: { label: "Other instance…", placeholder: "git.example.com" },
      },
    ],
    sources: [],
    requirements: [],
    names: ["GITHUB_TOKEN", "GITLAB_TOKEN"],
  },
  targets: () => Effect.succeed(GIT_HOSTS),
  signIn: () => Stream.make({ _tag: "SignedIn", identity: GIT_WHO }),
  detect: (sources) =>
    Effect.succeed(
      sources.some((source) => source.kind === "values")
        ? Option.some({ identity: GIT_WHO, source: "token" })
        : Option.none(),
    ),
  env: Effect.succeed({
    values: [
      {
        name: "GITHUB_TOKEN",
        value: Redacted.make("tok-SECRET"),
        sensitive: true,
        to: ["env"],
        file: false,
      },
    ],
    expiresAt: Option.none(),
  }),
})

describe("resuming a credential", () => {
  it("lists the hosts its form asks for a resumed login too, so the picker is there once the person signs out", async () => {
    const on = machine('<GitLogin id="git" form />')
    const signIn = Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      yield* rb.until("git", "SignedOut")
      yield* rb.act("git", {
        _tag: "SignIn",
        method: "token",
        fields: { token: Redacted.make("glpat-SECRET") },
        targets: { host: "github.com" },
      })
      yield* rb.until("git", "Ready")
    })
    await start(on, signIn, { providers: { git: gitForm } })
    const calls: ProviderCall[] = []
    const signedOut = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.until("git", "Ready")
        yield* rb.act("git", { _tag: "SignOut" })
        return yield* rb.until("git", "SignedOut")
      }),
      { providers: { git: gitForm }, calls },
    )
    expect(calls.filter(({ block, method }) => block === "git" && method === "signIn")).toEqual([])
    expect(signedOut).toMatchObject({ _tag: "SignedOut", choices: [{ options: GIT_HOSTS }] })
  })

  it("keeps the saved login while the block switches hosts, so a session closed then resumes Ready as it was", async () => {
    const on = machine('<GitLogin id="git" form />')
    const signIn = Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      yield* rb.until("git", "SignedOut")
      yield* rb.act("git", {
        _tag: "SignIn",
        method: "token",
        fields: { token: Redacted.make("glpat-SECRET") },
        targets: { host: "github.com" },
      })
      return yield* rb.until("git", "Ready")
    })
    const wasReady = await start(on, signIn, { providers: { git: gitForm } })
    const savedLogin = () =>
      on.database
        .events()
        .filter(({ kind }) => kind === "credential")
        .map(({ at: _at, ...event }) => event)
    const saved = savedLogin()
    expect(saved).toHaveLength(1)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.until("git", "Ready")
        yield* rb.act("git", { _tag: "Switch", level: "host" })
        yield* rb.until("git", "Switching")
        yield* rb.close
      }),
      { providers: { git: gitForm } },
    )
    expect(savedLogin()).toEqual(saved)
    const resumed = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("git", "Ready")),
      { providers: { git: gitForm } },
    )
    expect(resumed).toMatchObject({
      _tag: "Ready",
      identity: wasReady._tag === "Ready" ? wasReady.identity : {},
    })
  })

  const asksHost = defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    request: (props) => ({
      ...TOY_REGISTRY.CloudLogin.request(props),
      levels: { host: { look: { label: "Host" } }, role: { offersChange: true } },
    }),
  })
  const ON_GITHUB: Identity = { ...WHO, targets: { ...WHO.targets, host: GIT_HOSTS[0]! } }
  const heldByCloud = {
    registry: { ...REGISTRY, CloudLogin: asksHost },
    providers: {
      cloud: (): ScriptedProvider => ({
        env: Effect.succeed(CLOUD_ENV),
        detect: (sources, { pins }) =>
          pins?.account === "222"
            ? Effect.fail(
                new CredentialError({ kind: "pinMismatch", message: "The block pins another." }),
              )
            : Effect.succeed(
                sources.some(({ kind }) => kind === "values")
                  ? Option.some({ identity: ON_GITHUB, source: "values" })
                  : Option.none(),
              ),
        info: {
          ...CLOUD_INFO,
          methods: [{ name: "sso", label: "SSO", fields: [] }],
          levels: [
            { name: "host", label: "Host", chosen: "beforeSignIn" },
            { name: "account", label: "Account", chosen: "afterSignIn" },
            { name: "role", label: "Role", chosen: "afterSignIn", reach: true },
          ],
        },
        targets: (level) =>
          Effect.succeed(level === "host" ? GIT_HOSTS : [{ id: "ReadOnly", name: "ReadOnly" }]),
        signIn: (_method, _fields, { pins }) =>
          pins?.host === "gitlab.com"
            ? Stream.never
            : Stream.make({ _tag: "SignedIn", identity: ON_GITHUB }),
        select: () =>
          Effect.fail(
            new CredentialError({
              kind: "interactionRequired",
              message: "Sign in first.",
              interaction: { level: "role", id: "ReadOnly", name: "ReadOnly" },
            }),
          ),
        signInTo: () => Stream.never,
      }),
    },
  }
  const ssoAt = (host: string): CredentialAction => ({
    _tag: "SignIn",
    method: "sso",
    fields: {},
    targets: { host },
  })
  const TO_READ_ONLY = { level: "role", id: "ReadOnly" }
  const HELD_IN = {
    Switching: [{ _tag: "Switch", level: "host" }],
    SigningIn: [{ _tag: "Switch", level: "host" }, ssoAt("gitlab.com")],
    ChoosingTarget: [{ _tag: "ChangeTarget", level: "role" }],
    SigningInTo: [
      { _tag: "ChangeTarget", level: "role" },
      { _tag: "ChooseTarget", ...TO_READ_ONLY },
      { _tag: "SignInTo", ...TO_READ_ONLY },
    ],
  } satisfies Partial<Record<CredentialStateTag, ReadonlyArray<CredentialAction>>>
  const loginWith = (at: keyof typeof HELD_IN, props: string) =>
    `${FORM}\n\n<CloudLogin id="cloud" detect={false} inputsId="form"${props}${at === "Switching" || at === "SigningIn" ? ' role="Admin"' : ""} />`
  const submitRegion = (rb: Effect.Success<typeof open>, region: string) =>
    Effect.andThen(rb.set("form", { region, token: "form-SECRET" }), rb.run("form"))
  const cloudEnds = (rb: Effect.Success<typeof open>) =>
    Effect.map(
      eventually(
        rb.credential("cloud"),
        ({ credential }) => credential?._tag === "Ready" || credential?._tag === "SignedOut",
      ),
      ({ credential }) => credential,
    )
  const openedAndTrusted = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    return yield* cloudEnds(rb)
  })
  const holdingLogin = (at: keyof typeof HELD_IN) =>
    Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      yield* submitRegion(rb, "111")
      expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "SignedOut" })
      yield* rb.act("cloud", ssoAt("github.com"))
      expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
      for (const action of HELD_IN[at]) {
        expect(yield* rb.act("cloud", action)).toEqual({ _tag: "Accepted" })
        yield* settle
      }
      expect((yield* rb.credential("cloud")).credential).toMatchObject({ _tag: at })
      return rb
    })

  it.each([
    ["Switching", "a Reload that changes the block"],
    ["Switching", "a form entry its props read"],
    ["SigningIn", "a Reload that changes the block, let through by Cancel"],
    ["SigningIn", "a form entry its props read"],
    ["ChoosingTarget", "a Reload that changes the block"],
    ["ChoosingTarget", "a form entry its props read"],
    ["SigningInTo", "a form entry its props read"],
  ] as const)("keeps the login it held while %s through %s", async (at, change) => {
    const block = loginWith(at, ' account="111" region="{{ .inputs.region }}"')
    const on = machine(block)
    const kept = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* holdingLogin(at)
        if (change === "a form entry its props read") yield* submitRegion(rb, "222")
        else {
          on.files[RUNBOOK] = block.replace("{{ .inputs.region }}", "222")
          yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")
          if (at === "SigningIn")
            expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
        }
        const state = yield* cloudEnds(rb)
        yield* rb.close
        return state
      }),
      heldByCloud,
    )
    expect(kept).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
    const resumed = await start(on, openedAndTrusted, heldByCloud)
    expect(resumed).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
  })

  it.each(["Switching", "SigningIn", "ChoosingTarget", "SigningInTo"] as const)(
    "drops the login it held while %s once the block pins another account",
    async (at) => {
      const on = machine(loginWith(at, ' account="{{ .inputs.region }}"'))
      const dropped = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* holdingLogin(at)
          yield* submitRegion(rb, "222")
          return { state: yield* cloudEnds(rb), events: yield* rb.close }
        }),
        heldByCloud,
      )
      expect(dropped.state).toMatchObject({ _tag: "SignedOut" })
      expect(dropped.events.map(({ event }) => event._tag)).toContain("SavedLoginRefused")
      const resumed = await start(on, openedAndTrusted, heldByCloud)
      expect(resumed).toMatchObject({ _tag: "SignedOut" })
    },
  )

  const accountLogin = (props: string) =>
    `<Form id="form">\n\`\`\`yaml\n- name: account\n  type: string\n- name: region\n  type: string\n\`\`\`\n</Form>\n\n<CloudLogin id="cloud" detect={false} inputsId="form" ${props} />`
  const FROM_THE_FORM = 'account="{{ .inputs.account }}" region="{{ .inputs.region }}"'
  const submitAccount = (rb: Effect.Success<typeof open>, account: string, region: string) =>
    Effect.andThen(rb.set("form", { account, region }), rb.run("form"))
  const reloadWith = (on: Machine, rb: Effect.Success<typeof open>, props: string) =>
    Effect.gen(function* () {
      on.files[RUNBOOK] = accountLogin(props)
      yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")
    })
  const checksHeld = (provider: ScriptedProvider) => {
    const gate = Deferred.makeUnsafe<void>()
    let asked = 0
    return {
      open: Deferred.succeed(gate, undefined),
      askedTimes: (times: number) =>
        eventually(
          Effect.sync(() => asked),
          (now) => now >= times,
        ),
      cloud: (): ScriptedProvider => ({
        ...provider,
        detect: (sources, constraints) => {
          if (!sources.some(({ kind }) => kind === "values"))
            return provider.detect!(sources, constraints)
          asked += 1
          return Effect.andThen(Deferred.await(gate), provider.detect!(sources, constraints))
        },
      }),
    }
  }
  const AGAIN = ["a resume", "a form entry", "a Reload"] as const
  const CHANGES = ["a form entry its props read", "a Reload that changes the block"] as const
  const signedInByHand = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    yield* submitAccount(rb, "111", "one")
    expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "SignedOut" })
    yield* rb.act("cloud", ssoAt("github.com"))
    expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
    return rb
  })
  const changedWhileChecked = async (
    on: Machine,
    first: (typeof AGAIN)[number],
    second: (typeof CHANGES)[number],
    account: string,
  ) => {
    const checks = checksHeld(heldByCloud.providers.cloud())
    const held = { ...heldByCloud, providers: { cloud: checks.cloud } }
    const changed = (rb: Effect.Success<typeof open>) =>
      Effect.gen(function* () {
        yield* checks.askedTimes(1)
        expect((yield* rb.credential("cloud")).credential).toEqual({ _tag: "Detecting" })
        if (second === "a form entry its props read") yield* submitAccount(rb, account, "three")
        else yield* reloadWith(on, rb, `account="${account}" region="three"`)
        yield* settle
        yield* checks.open
        yield* checks.askedTimes(2)
        return { state: yield* cloudEnds(rb), events: yield* rb.close }
      })
    if (first === "a resume") {
      await start(
        on,
        Effect.flatMap(signedInByHand, (rb) => rb.close),
        heldByCloud,
      )
      return start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          return yield* changed(rb)
        }),
        held,
      )
    }
    return start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInByHand
        if (first === "a form entry") yield* submitAccount(rb, "111", "two")
        else yield* reloadWith(on, rb, `${FROM_THE_FORM} looks`)
        return yield* changed(rb)
      }),
      held,
    )
  }

  it.each(AGAIN.flatMap((first) => CHANGES.map((second) => [first, second] as const)))(
    "keeps the login it checks again after %s through %s",
    async (first, second) => {
      const on = machine(accountLogin(FROM_THE_FORM))
      const kept = await changedWhileChecked(on, first, second, "111")
      expect(kept.state).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
      expect(kept.events.map(({ event }) => event._tag)).not.toContain("SavedLoginRefused")
      const resumed = await start(on, openedAndTrusted, heldByCloud)
      expect(resumed).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
    },
  )

  it.each(AGAIN.flatMap((first) => CHANGES.map((second) => [first, second] as const)))(
    "drops the login it checks again after %s once %s asks for another account",
    async (first, second) => {
      const on = machine(accountLogin(FROM_THE_FORM))
      const dropped = await changedWhileChecked(on, first, second, "222")
      expect(dropped.state).toMatchObject({ _tag: "SignedOut" })
      expect(dropped.events.map(({ event }) => event._tag)).toContain("SavedLoginRefused")
      const resumed = await start(on, openedAndTrusted, heldByCloud)
      expect(resumed).toMatchObject({ _tag: "SignedOut" })
    },
  )

  const LOOKS_AGAIN = ["Check again", "a form entry its props read"] as const
  const unopenedOnce = (cloudLogin: () => ScriptedProvider) => {
    let opens = 0
    return {
      get cloud() {
        if (opens++ === 0) throw new Error("no provider")
        return cloudLogin
      },
    }
  }
  const unavailable = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    yield* rb.until("cloud", "Unavailable")
    return rb
  })
  const closed = Effect.flatMap((rb: Effect.Success<typeof open>) => rb.close)
  const looksAgain = (
    on: Machine,
    how: (typeof LOOKS_AGAIN)[number],
    {
      account = "111",
      cloudLogin = heldByCloud.providers.cloud,
      calls = [] as ProviderCall[],
    } = {},
  ) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* unavailable
        if (how === "Check again") yield* rb.act("cloud", { _tag: "CheckAgain" })
        else yield* submitAccount(rb, account, "two")
        return { state: yield* cloudEnds(rb), events: yield* rb.close }
      }),
      { ...heldByCloud, providers: unopenedOnce(cloudLogin), calls },
    )

  it.each(LOOKS_AGAIN)(
    "keeps the saved login while its provider can't be opened, and signs in with it after %s",
    async (how) => {
      const on = machine(accountLogin(FROM_THE_FORM))
      await start(on, closed(signedInByHand), heldByCloud)
      const calls: ProviderCall[] = []
      const kept = await looksAgain(on, how, { calls })
      expect(kept.state).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
      expect(kept.events.map(({ event }) => event._tag)).not.toContain("SavedLoginRefused")
      const resumed = await start(on, openedAndTrusted, { ...heldByCloud, calls })
      expect(resumed).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
      const toldOff = calls.flatMap(({ method, args: [, config] }) =>
        method === "open"
          ? [Predicate.hasProperty(config, "detectionOff") && config.detectionOff]
          : [],
      )
      expect(toldOff).toEqual([true, true, true])
      expect(detectedIn(calls)).toEqual([["values"], ["values"]])
    },
  )

  it("keeps the saved login of a session closed while its provider couldn't be opened", async () => {
    const on = machine(accountLogin(FROM_THE_FORM))
    await start(on, closed(signedInByHand), heldByCloud)
    await start(on, closed(unavailable), {
      ...heldByCloud,
      providers: unopenedOnce(heldByCloud.providers.cloud),
    })
    const kept = await looksAgain(on, "Check again")
    expect(kept.state).toMatchObject({ _tag: "Ready", identity: ON_GITHUB })
  })

  const refusing = (): ScriptedProvider => ({
    ...heldByCloud.providers.cloud(),
    detect: () => Effect.succeed(Option.none()),
  })
  it.each([
    ["the provider refuses it", "Check again", { cloudLogin: refusing }],
    ["the block asks for another account", "a form entry its props read", { account: "222" }],
  ] as const)(
    "drops the saved login its provider couldn't be opened for once %s after %s",
    async (_why, how, given) => {
      const on = machine(accountLogin(FROM_THE_FORM))
      await start(on, closed(signedInByHand), heldByCloud)
      const dropped = await looksAgain(on, how, given)
      expect(dropped.events.map(({ event }) => event._tag)).toContain("SavedLoginRefused")
      expect(dropped.state).toMatchObject({ _tag: "SignedOut" })
      const resumed = await start(on, openedAndTrusted, heldByCloud)
      expect(resumed).toMatchObject({ _tag: "SignedOut" })
    },
  )

  it("hides a sensitive value that only the account output holds, changed again before the login was checked with it", async () => {
    const on = machine(
      `${FORM}\n\n<CloudLogin id="cloud" account="111" role="Admin" region="{{ .inputs.token }}" inputsId="form" />`,
    )
    const checks = checksHeld({
      ...cloud(() => true)(),
      env: outputtingAccount("token-two-SECRET")().env!,
    })
    const submitToken = (rb: Effect.Success<typeof open>, token: string) =>
      Effect.andThen(rb.set("form", { region: "eu-west-1", token }), rb.run("form"))
    const events = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* submitToken(rb, "token-one-SECRET")
        yield* rb.until("cloud", "Ready")
        yield* submitToken(rb, "token-two-SECRET")
        yield* checks.askedTimes(1)
        yield* submitToken(rb, "token-three-SECRET")
        yield* checks.askedTimes(2)
        yield* checks.open
        yield* rb.until("cloud", "Ready")
        return yield* rb.close
      }),
      { providers: { cloud: checks.cloud } },
    )
    expect(publishedIn(events).at(-1)?.event).toMatchObject({
      block: "cloud",
      outputs: { account: { _tag: "Hidden" } },
    })
  })

  it("keeps a source's value masked in the outputs of the login it held while a target was being chosen", async () => {
    const on = machine(FROM_TENANT_KEY(" levels={{ role: { offersChange: true } }}"))
    const events = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* readyFromKey
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.act("cloud", signInWithSso)
        expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "Ready", source: "sso" })
        yield* rb.act("cloud", { _tag: "ChangeTarget", level: "role" })
        yield* rb.until("cloud", "ChoosingTarget")
        on.files[RUNBOOK] = FROM_TENANT_KEY(
          ' region="eu-west-1" levels={{ role: { offersChange: true } }}',
        )
        yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")
        expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "Ready", source: "sso" })
        return yield* rb.close
      }),
      {
        providers: {
          cloud: signingInWith({
            signIn: () => Stream.make({ _tag: "SignedIn", identity: WHO } as const),
            targets: () => Effect.succeed([{ id: "ReadOnly", name: "ReadOnly" }]),
            env: outputtingAccount("held-tenant-SECRET")().env!,
          }),
        },
      },
    )
    expect(publishedIn(events)).toHaveLength(4)
    expect(JSON.stringify(events)).not.toContain("held-tenant-SECRET")
  })

  const GIVES_LATE = ["is reset", "gives another value"] as const
  const keysLateFor = (at?: keyof typeof HELD_IN) =>
    `<Run id="keys" command="tenant" outputs={["secretTenant"]} />\n\n<CloudLogin id="cloud" sources={["env", { block: "keys" }]} account="111"${at === "ChoosingTarget" ? "" : ' role="Admin"'} />`
  const showing = (script: Partial<ScriptedProvider>, identity = ON_GITHUB) => ({
    ...heldByCloud.providers.cloud(),
    detect: () => Effect.succeed(Option.some({ identity, source: "env" })),
    ...script,
  })
  const HIDDEN_ACCOUNT = { block: "cloud", outputs: { account: { _tag: "Hidden" } } }
  const givesLate = (rb: Effect.Success<typeof open>, then: (typeof GIVES_LATE)[number]) =>
    Effect.gen(function* () {
      yield* rb.run("keys")
      if (then === "is reset") yield* rb.reset("keys")
      else yield* rb.run("keys")
    })
  const seenByBoth = (rb: Effect.Success<typeof open>) =>
    Effect.all([
      rb.credential("cloud"),
      Effect.provideService(rb.credential("cloud"), Caller, { origin: "agent" }),
    ])
  const sinceKeysRan = (events: ReadonlyArray<EventEnvelope>) =>
    events.slice(
      events.findIndex(({ event }) => event._tag === "OutputsPublished" && event.block === "keys"),
    )
  const lateKeys = (cloudLogin: () => ScriptedProvider) => {
    let runs = 0
    const value = () => (runs++ === 0 ? "held-tenant-SECRET" : "third-tenant-SECRET")
    return {
      providers: { cloud: cloudLogin },
      registry: {
        ...heldByCloud.registry,
        Run: defineTask({
          ...run,
          run: () =>
            Stream.suspend(() =>
              Stream.make({ _tag: "Output", key: "secretTenant", value: value() } as const),
            ),
        }),
      },
      settings: { agentAccess: true },
    }
  }
  const heldThenCancelled = (
    on: Machine,
    at: keyof typeof HELD_IN,
    then: (typeof GIVES_LATE)[number],
    cloudLogin: () => ScriptedProvider,
  ) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        const answers = []
        for (const action of HELD_IN[at]) answers.push(yield* rb.act("cloud", action))
        expect((yield* rb.credential("cloud")).credential).toMatchObject({ _tag: at })
        yield* givesLate(rb, then)
        const held = yield* seenByBoth(rb)
        for (const _ of at === "SigningIn" ? [1, 2] : [1])
          answers.push(yield* rb.act("cloud", { _tag: "Cancel" }))
        expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "Ready" })
        const seen = JSON.stringify([answers, held, yield* seenByBoth(rb)])
        return { seen, events: sinceKeysRan(yield* rb.close) }
      }),
      lateKeys(cloudLogin),
    )

  const hiddenOnceOpenedAgain = async (on: Machine, cloudLogin: () => ScriptedProvider) => {
    const again = await start(on, readyAgain, lateKeys(cloudLogin))
    expect(publishedIn(again.events).at(-1)?.event).toMatchObject(HIDDEN_ACCOUNT)
    expect(JSON.stringify(again)).not.toContain("held-tenant-SECRET")
  }

  it.each(
    (["Switching", "ChoosingTarget"] as const).flatMap((at) =>
      GIVES_LATE.map((then) => [at, then] as const),
    ),
  )(
    "hides what only the account output holds, given as a secret while the login is held in %s, once its source block %s and Cancel goes back",
    async (at, then) => {
      const on = machine(keysLateFor(at))
      const cloudLogin = () => showing({ env: outputtingAccount("held-tenant-SECRET")().env! })
      const { seen, events } = await heldThenCancelled(on, at, then, cloudLogin)
      expect(publishedIn(events).at(-1)?.event).toMatchObject(HIDDEN_ACCOUNT)
      expect(seen).not.toContain("held-tenant-SECRET")
      expect(JSON.stringify(events)).not.toContain("held-tenant-SECRET")

      await hiddenOnceOpenedAgain(on, cloudLogin)
    },
  )

  it.each(GIVES_LATE)(
    "hides what the login's name holds, given as a secret while a sign-in from Switch host is under way, once its source block %s and Cancel goes back",
    async (then) => {
      const on = machine(keysLateFor("SigningIn"))
      const naming = { ...ON_GITHUB, principal: "user@held-tenant-SECRET" }
      const { seen, events } = await heldThenCancelled(on, "SigningIn", then, () =>
        showing({}, naming),
      )
      expect(seen).toContain("user@<redacted>")
      expect(JSON.stringify([seen, events])).not.toContain("held-tenant-SECRET")
    },
  )

  it.each(GIVES_LATE)(
    "hides what only the account output holds, given as a secret while the saved login is checked again, once its source block %s",
    async (then) => {
      const on = machine(keysLateFor())
      const cloudLogin = () => showing({ env: outputtingAccount("held-tenant-SECRET")().env! })
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "Ready")
        }),
        lateKeys(cloudLogin),
      )
      const checks = checksHeld(cloudLogin())
      const { seen, events } = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* checks.askedTimes(1)
          yield* givesLate(rb, then)
          expect((yield* rb.credential("cloud")).credential).toEqual({ _tag: "Detecting" })
          yield* checks.open
          expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "Ready" })
          return { seen: JSON.stringify(yield* seenByBoth(rb)), events: yield* rb.close }
        }),
        lateKeys(checks.cloud),
      )
      expect(publishedIn(events).at(-1)?.event).toMatchObject(HIDDEN_ACCOUNT)
      expect(JSON.stringify([seen, events])).not.toContain("held-tenant-SECRET")

      await hiddenOnceOpenedAgain(on, cloudLogin)
    },
  )

  it.each(GIVES_LATE)(
    "hides what only the account output holds, given as a secret while the saved login's provider can't be opened, once its source block %s",
    async (then) => {
      const on = machine(keysLateFor())
      const cloudLogin = () => showing({ env: outputtingAccount("held-tenant-SECRET")().env! })
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "Ready")
        }),
        lateKeys(cloudLogin),
      )
      const { seen, events } = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* unavailable
          yield* givesLate(rb, then)
          yield* rb.act("cloud", { _tag: "CheckAgain" })
          expect(yield* cloudEnds(rb)).toMatchObject({ _tag: "Ready" })
          return { seen: JSON.stringify(yield* seenByBoth(rb)), events: yield* rb.close }
        }),
        { ...lateKeys(cloudLogin), providers: unopenedOnce(cloudLogin) },
      )
      expect(publishedIn(events).at(-1)?.event).toMatchObject(HIDDEN_ACCOUNT)
      expect(JSON.stringify([seen, events])).not.toContain("held-tenant-SECRET")
    },
  )

  it.each(["Switching", "SigningIn", "ChoosingTarget"] as const)(
    "hides what only the account output holds, given as a secret while the login is held in %s, in a session closed there and opened again",
    async (at) => {
      const on = machine(keysLateFor(at))
      const cloudLogin = () => showing({ env: outputtingAccount("held-tenant-SECRET")().env! })
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "Ready")
          for (const action of HELD_IN[at]) yield* rb.act("cloud", action)
          yield* givesLate(rb, "is reset")
          expect((yield* rb.credential("cloud")).credential).toMatchObject({ _tag: at })
          yield* rb.close
        }),
        lateKeys(cloudLogin),
      )
      await hiddenOnceOpenedAgain(on, cloudLogin)
    },
  )

  it.each(["Detecting", "Unavailable"] as const)(
    "hides what only the account output holds, given as a secret while the saved login is held in %s, in a session closed there and opened again",
    async (at) => {
      const on = machine(keysLateFor())
      const cloudLogin = () => showing({ env: outputtingAccount("held-tenant-SECRET")().env! })
      const readyThenClosed = Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        yield* rb.close
      })
      await start(on, readyThenClosed, lateKeys(cloudLogin))
      const gated = checksHeld(cloudLogin()).cloud
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.until("cloud", at)
          yield* givesLate(rb, "is reset")
          expect((yield* rb.credential("cloud")).credential).toMatchObject({ _tag: at })
          yield* rb.close
        }),
        {
          ...lateKeys(gated),
          ...(at === "Unavailable" && { providers: unopenedOnce(gated) }),
        },
      )
      await hiddenOnceOpenedAgain(on, cloudLogin)
    },
  )

  it.each([
    ["a sign-out", [{ _tag: "SignOut" }], "SignedOut"],
    ["a failed sign-in to a target", HELD_IN.SigningInTo, "ChoosingTarget"],
  ] satisfies ReadonlyArray<
    readonly [string, ReadonlyArray<CredentialAction>, CredentialStateTag]
  >)("saves no login again that %s dropped, once a secret is given", async (_by, actions, at) => {
    const on = machine(keysLateFor("ChoosingTarget"))
    const savedLogins = () => on.database.events().filter(({ kind }) => kind === "credential")
    const failed = new CredentialError({ kind: "providerFailed", message: "It is closed." })
    const cloudLogin = () =>
      showing({
        env: outputtingAccount("held-tenant-SECRET")().env!,
        signInTo: () => Stream.fail(failed),
      })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        expect(savedLogins()).toHaveLength(1)
        for (const action of actions) {
          expect(yield* rb.act("cloud", action)).toEqual({ _tag: "Accepted" })
          yield* settle
        }
        yield* rb.until("cloud", at)
        yield* givesLate(rb, "is reset")
        expect((yield* rb.credential("cloud")).credential).toMatchObject({ _tag: at })
        yield* rb.close
      }),
      lateKeys(cloudLogin),
    )
    expect(savedLogins()).toEqual([])
  })

  it.each([
    ["a named login", "octocat", { principal: "octocat" }],
    [
      "a token whose user nobody told",
      "the token typed in",
      { principal: "the token in git's outputs", unnamed: true as const },
    ],
  ])(
    "takes up %s that was saved with no unnamed key in its identity",
    async (_case, savedAs, foundAs) => {
      const on = machine('<GitLogin id="git" form />')
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", {
            _tag: "SignIn",
            method: "token",
            fields: { token: Redacted.make("glpat-SECRET") },
            targets: { host: "github.com" },
          })
          yield* rb.until("git", "Ready")
        }),
        { providers: { git: gitForm } },
      )
      const row = on.database.events().find(({ kind }) => kind === "credential")!
      on.database.put({
        ...row,
        payload: testCiphertext(
          `{"provider":"git","source":"token","identity":{"principal":"${savedAs}","kind":"user","method":"token","targets":{"host":{"id":"github.com","name":"GitHub"}}},"values":{"GITHUB_TOKEN":{"value":"tok-SECRET","secret":true,"to":["env"],"file":false}},"pins":{}}`,
        ),
      })
      const identity = { ...GIT_WHO, ...foundAs }
      const state = await start(
        on,
        Effect.flatMap(open, (rb) =>
          Effect.race(rb.until("git", "Ready"), rb.until("git", "SignedOut")),
        ),
        {
          providers: {
            git: (): ScriptedProvider => ({
              ...gitForm(),
              detect: () => Effect.succeed(Option.some({ identity, source: "token" })),
            }),
          },
        },
      )
      expect(state).toMatchObject({ _tag: "Ready", identity })
    },
  )

  const FROM_KEYS =
    '<Run id="keys" command="deploy" outputs={["url", "secretToken"]} />\n\n<GitLogin id="git" form />'
  const fromKeys = {
    ...REGISTRY,
    GitLogin: defineCredential({
      ...TOY_REGISTRY.GitLogin,
      request: (props) => ({
        ...TOY_REGISTRY.GitLogin.request(props),
        detect: [{ kind: "outputs" as const, from: blockId("keys") }],
      }),
    }),
  }
  const NAMING_ITS_KEY = { ...GIT_WHO, principal: "user:tok-SECRET" }
  const gitNamingItsKey = (): ScriptedProvider => ({
    ...gitForm(),
    detect: () => Effect.succeed(Option.some({ identity: NAMING_ITS_KEY, source: "keys" })),
    signIn: () => Stream.make({ _tag: "SignedIn", identity: { ...GIT_WHO, principal: "octocat" } }),
  })
  const withKeys = { providers: { git: gitNamingItsKey }, registry: fromKeys }

  const readyFromKeys = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    yield* rb.run("keys")
    yield* rb.until("git", "Found")
    yield* rb.act("git", { _tag: "Confirm" })
    yield* rb.until("git", "Ready")
    yield* rb.reset("keys")
    return rb
  })

  it("drops the saved login, and the source's value with it, on SignOut", async () => {
    const on = machine(FROM_KEYS)
    const saved = () => on.database.events().filter(({ kind }) => kind === "credential")
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* readyFromKeys
        expect(saved()).toHaveLength(1)
        yield* rb.act("git", { _tag: "SignOut" })
        yield* rb.until("git", "SignedOut")
        yield* rb.close
      }),
      withKeys,
    )
    expect(saved()).toEqual([])
  })

  it("saves the login a switch signs in without the earlier login's source value", async () => {
    const on = machine(FROM_KEYS)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* readyFromKeys
        yield* rb.act("git", { _tag: "Switch", level: "host" })
        yield* rb.until("git", "Switching")
        yield* rb.act("git", {
          _tag: "SignIn",
          method: "token",
          fields: { token: Redacted.make("glpat-SECRET") },
          targets: { host: "gitlab.com" },
        })
        yield* rb.until("git", "Ready")
        yield* rb.close
      }),
      withKeys,
    )
    const host = { id: "github.com", name: "user:tok-SECRET" }
    const namingTheKey = (): ScriptedProvider => ({
      ...gitNamingItsKey(),
      detect: () =>
        Effect.succeed(
          Option.some({ identity: { ...GIT_WHO, targets: { host } }, source: "keys" }),
        ),
    })
    const resumed = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("git", "Ready")),
      { ...withKeys, providers: { git: namingTheKey } },
    )
    expect(resumed).toMatchObject({ identity: { targets: { host: { name: "user:tok-SECRET" } } } })
  })

  it.each([
    ["keeps the block", "", 1],
    ["changes it, so that its login is taken again", ' host="github.com"', 2],
  ])(
    "stays masked through a reload that %s, its source block reset",
    async (_name, prop, detections) => {
      const on = machine(FROM_KEYS)
      const events = await start(
        on,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* readyFromKeys
          on.files[RUNBOOK] = `${FROM_KEYS.replace("form />", `form${prop} />`)}\n\nMore text.`
          expect(yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")).toEqual(
            {
              _tag: "Reloaded",
            },
          )
          yield* engine.waitForBlock({
            session: rb.view.session,
            block: blockId("git"),
            timeoutMillis: 5_000,
          })
          expect((yield* rb.credential("git")).credential).toMatchObject({
            _tag: "Ready",
            identity: { principal: "user:<redacted>" },
          })
          return yield* rb.close
        }),
        withKeys,
      )
      expect(
        events.filter(
          ({ event }) => event._tag === "CredentialChanged" && event.state._tag === "Detecting",
        ),
      ).toHaveLength(detections)
      expect(JSON.stringify(events)).not.toContain("tok-SECRET")
    },
  )

  it("leaves the saved login as it was through a switch whose sign-in names no host, is not taken, or fails: nothing is dropped, and the session resumes Ready", async () => {
    const on = machine('<GitLogin id="git" form />')
    const gitSwitching = (): ScriptedProvider => ({
      ...gitForm(),
      signIn: (_method, fields) => {
        const token = Redacted.value(fields["token"] ?? Redacted.make(""))
        if (token === "down")
          return Stream.fail(
            new CredentialError({ kind: "providerFailed", message: "The provider stopped." }),
          )
        return Stream.make({
          _tag: "SignedIn",
          identity:
            token === "expiring"
              ? { ...GIT_WHO, expiresAt: DateTime.makeUnsafe(Date.now() + 60_000) }
              : GIT_WHO,
        })
      },
    })
    const at = (token: string, host?: string) =>
      ({
        _tag: "SignIn",
        method: "token",
        fields: { token: Redacted.make(token) },
        ...(host === undefined ? {} : { targets: { host } }),
      }) as const
    const savedLogin = () =>
      on.database
        .events()
        .filter(({ kind }) => kind === "credential")
        .map(({ at: _at, ...event }) => event)
    const refusedWith = (rb: Effect.Success<typeof open>, kind: CredentialErrorKind) =>
      Effect.gen(function* () {
        for (let i = 0; i < 300; i++) {
          const { credential } = yield* rb.credential("git")
          if (credential?._tag === "Switching" && credential.lastError?.kind === kind)
            return credential
          yield* Effect.sleep("10 millis")
        }
        return yield* Effect.die(new Error(`git did not say ${kind}`))
      })
    const wasReady = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("git", "SignedOut")
        yield* rb.act("git", at("glpat-SECRET", "github.com"))
        return yield* rb.until("git", "Ready")
      }),
      { providers: { git: gitSwitching } },
    )
    const saved = savedLogin()
    expect(saved).toHaveLength(1)
    const calls: ProviderCall[] = []
    const switched = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.until("git", "Ready")
        yield* rb.act("git", { _tag: "Switch", level: "host" })
        yield* rb.until("git", "Switching")
        expect(yield* rb.act("git", at("glpat-ONE"))).toMatchObject({ _tag: "NotOffered" })
        yield* rb.act("git", at("expiring", "gitlab.com"))
        const refused = yield* refusedWith(rb, "expired")
        yield* rb.act("git", at("down", "gitlab.com"))
        const failed = yield* refusedWith(rb, "providerFailed")
        yield* rb.close
        return { refused, failed }
      }),
      { providers: { git: gitSwitching }, calls },
    )
    expect(switched.refused).toMatchObject({ lastError: { kind: "expired" } })
    expect(switched.failed).toMatchObject({ lastError: { kind: "providerFailed" } })
    expect(calls.filter(({ block, method }) => block === "git" && method === "signOut")).toEqual([])
    expect(savedLogin()).toEqual(saved)
    const resumed = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("git", "Ready")),
      { providers: { git: gitSwitching } },
    )
    expect(resumed).toMatchObject({
      _tag: "Ready",
      identity: wasReady._tag === "Ready" ? wasReady.identity : {},
    })
  })

  it("keeps a login made from a sensitive output masked in a session opened again, its source block reset", async () => {
    const on = machine(
      '<Run id="keys" command="deploy" outputs={["url", "secretToken"]} />\n\n<CloudLogin id="cloud" keysFrom="keys" account="111" role="Admin" />',
    )
    const provider = cloud((source) => source.kind === "values", {
      ...WHO,
      principal: "user:tok-SECRET",
    })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("keys")
        yield* rb.until("cloud", "Ready")
        yield* rb.reset("keys")
      }),
      { providers: { cloud: provider } },
    )
    expect(inClear(on.database, "tok-SECRET")).toBe(false)

    const state = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Ready")),
      { providers: { cloud: provider } },
    )
    expect(state).toMatchObject({ identity: { principal: "user:<redacted>" } })
  })

  const heldLogin = defineCredential({
    name: "HeldLogin",
    since: "0.1.0",
    class: "credential",
    props: Schema.Struct({ tenants: Schema.Array(ReachRole) }),
    children: { kind: "none" },
    references: {},
    effects: ["network"],
    scope: "aws",
    provider: "cloud",
    envNames: ["CLOUD_TOKEN", "CLOUD_ACCOUNT"],
    outputs: () => ({ account: { sensitive: false }, token: { sensitive: true } }),
    request: () => TOY_REGISTRY.CloudLogin.request({}),
    instruction: () => [],
    reach: {
      prop: "tenants",
      level: "tenant",
      noun: { one: "tenant", many: "tenants" },
      env: "TENANT_",
      roles: (p) => p.tenants,
    },
  })
  const WITH_TENANTS = { ...REGISTRY, HeldLogin: heldLogin }
  const namingTenant = (tenant: string) => (): ScriptedProvider => ({
    ...cloud(() => true, {
      ...WHO,
      principal: `user@${tenant}`,
      targets: { account: WHO.targets.account!, tenant: { id: "home", name: "Home" } },
    })(),
    info: {
      ...CLOUD_INFO,
      levels: [
        { name: "account", label: "Account", chosen: "afterSignIn" },
        { name: "tenant", label: "Tenant", chosen: "afterSignIn", optional: true, reach: true },
      ],
    },
  })
  const savedLogins = (on: Machine) =>
    on.database.events().filter(({ kind }) => kind === "credential")

  it("keeps a tenant id a login was made with masked in a session opened again, its source block reset, and drops it on SignOut", async () => {
    const on = machine(
      '<Run id="keys" command="tenant" outputs={["secretTenant"]} />\n\n<HeldLogin id="cloud" tenants={[{ role: "prod", id: "{{ .outputs.keys.secretTenant }}" }]} />',
    )
    const providers = { cloud: namingTenant("held-tenant-SECRET") }
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("keys")
        yield* rb.until("cloud", "Found")
        yield* rb.act("cloud", { _tag: "Confirm" })
        yield* rb.until("cloud", "Ready")
        yield* rb.reset("keys")
        yield* rb.close
      }),
      { providers, registry: WITH_TENANTS },
    )
    expect(inClear(on.database, "held-tenant-SECRET")).toBe(false)

    const again = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const state = yield* rb.until("cloud", "Ready")
        const person = yield* rb.credential("cloud")
        const agent = yield* Effect.provideService(rb.credential("cloud"), Caller, {
          origin: "agent",
        })
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", "SignedOut")
        return { state, shown: JSON.stringify([person, agent]), events: yield* rb.close }
      }),
      { providers, registry: WITH_TENANTS, settings: { agentAccess: true } },
    )
    expect(again.state).toMatchObject({ identity: { principal: "user@<redacted>" } })
    expect(again.shown).not.toContain("held-tenant-SECRET")
    expect(JSON.stringify(again.events)).not.toContain("held-tenant-SECRET")
    expect(inClear(on.database, "held-tenant-SECRET")).toBe(false)
    expect(savedLogins(on)).toEqual([])
  })

  it("saves a key a source gave only after the login was Ready, so a session opened again masks it", async () => {
    const on = machine(
      '<Run id="keys" command="tenant" outputs={["secretTenant"]} />\n\n<CloudLogin id="cloud" sources={["env", { block: "keys" }]} account="111" role="Admin" />',
    )
    const providers = {
      cloud: cloud(() => true, { ...WHO, principal: "user@held-tenant-SECRET" }),
    }
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        yield* rb.run("keys")
        yield* rb.reset("keys")
        yield* rb.close
      }),
      { providers },
    )
    expect(inClear(on.database, "held-tenant-SECRET")).toBe(false)
    const state = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Ready")),
      { providers },
    )
    expect(state).toMatchObject({ identity: { principal: "user@<redacted>" } })
  })

  it("leaves an agent's waiting approval when a login keeps another value masked", async () => {
    const on = machine(
      '<Run id="keys" command="tenant" outputs={["secretTenant"]} />\n\n<CloudLogin id="cloud" sources={["env", { block: "keys" }]} account="111" role="Admin" />',
    )
    const providers = {
      cloud: cloud(() => true, { ...WHO, principal: "user@held-tenant-SECRET" }),
    }
    const approval = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        const asked = yield* Effect.provideService(rb.act("cloud", { _tag: "SignOut" }), Caller, {
          origin: "agent",
        })
        yield* rb.run("keys")
        const view = yield* rb.credential("cloud")
        yield* rb.close
        return [asked._tag, view.approval?.action]
      }),
      { providers, settings: { agentAccess: true } },
    )
    expect(approval).toEqual(["AwaitingApproval", "SignOut"])
  })

  const FROM_TENANT_KEY = (more = "") =>
    `<Run id="keys" command="tenant" outputs={["secretTenant"]} />\n\n<CloudLogin id="cloud" keysFrom="keys" account="111"${more} />`
  const signingInWith = (script: Partial<ScriptedProvider>) => (): ScriptedProvider => ({
    ...cloud((source) => source.kind === "values")(),
    info: {
      ...CLOUD_INFO,
      methods: [{ name: "sso", label: "SSO", fields: [] }],
    },
    ...script,
  })
  const signInWithSso = { _tag: "SignIn", method: "sso", fields: {} } as const
  const onceShown = (rb: Effect.Success<typeof open>, shows: (state: string) => boolean) =>
    eventually(rb.credential("cloud"), ({ credential }) => shows(JSON.stringify(credential)))
  const readyFromKey = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    yield* rb.run("keys")
    yield* rb.until("cloud", "Ready")
    yield* rb.reset("keys")
    return rb
  })

  it("masks a resumed login's key in its provider's words once the login is signed out", async () => {
    const on = machine(FROM_TENANT_KEY(' role="Admin"'))
    const providers = {
      cloud: signingInWith({
        signIn: () =>
          Stream.fail(
            new CredentialError({
              kind: "accessDenied",
              message: "No access with held-tenant-SECRET.",
            }),
          ),
      }),
    }
    await start(
      on,
      Effect.flatMap(readyFromKey, (rb) => rb.close),
      { providers },
    )
    const seen = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", signInWithSso)
        const state = (yield* onceShown(rb, (shown) => shown.includes("No access"))).credential
        const agent = yield* Effect.provideService(rb.credential("cloud"), Caller, {
          origin: "agent",
        })
        return { state, agent, events: yield* rb.close }
      }),
      { providers, settings: { agentAccess: true } },
    )
    expect(seen.state).toMatchObject({ lastError: { message: "No access with <redacted>." } })
    expect(JSON.stringify([seen.agent, seen.events])).not.toContain("held-tenant-SECRET")
  })

  it("saves a key only the provider still holds when the login comes to name it, so a session opened again masks it", async () => {
    const on = machine(
      FROM_TENANT_KEY(
        " levels={{ account: { offersChange: true }, role: { offersChange: true } }}",
      ),
    )
    const namingTheTenant: Identity = {
      ...WHO,
      principal: "user@held-tenant-SECRET",
      targets: { account: WHO.targets.account!, role: { id: "ReadOnly", name: "ReadOnly" } },
    }
    const providers = {
      cloud: signingInWith({
        signIn: () => Stream.make({ _tag: "SignedIn", identity: WHO } as const),
        targets: () =>
          Effect.succeed([
            { id: "Admin", name: "Admin" },
            { id: "ReadOnly", name: "ReadOnly" },
          ]),
        select: () => Effect.succeed(namingTheTenant),
      }),
    }
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* readyFromKey
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", signInWithSso)
        yield* onceShown(rb, (shown) => shown.includes('"source":"sso"'))
        yield* rb.act("cloud", { _tag: "ChangeTarget", level: "role" })
        yield* rb.until("cloud", "ChoosingTarget")
        yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
        const changed = yield* onceShown(rb, (shown) => shown.includes("user@"))
        expect(changed.credential).toMatchObject({ identity: { principal: "user@<redacted>" } })
        yield* rb.close
      }),
      { providers },
    )
    const again = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Ready")),
      {
        providers: {
          cloud: signingInWith({
            detect: () => Effect.succeed(Option.some({ identity: namingTheTenant, source: "env" })),
          }),
        },
      },
    )
    expect(again).toMatchObject({ identity: { principal: "user@<redacted>" } })
    expect(inClear(on.database, "held-tenant-SECRET")).toBe(false)
  })

  const outputtingAccount = (account: string) => (): ScriptedProvider => ({
    ...namingTenant("home")(),
    env: Effect.succeed({
      values: [
        {
          name: "account",
          value: Redacted.make(account),
          sensitive: false,
          to: ["output"],
          file: false,
        },
      ],
      expiresAt: Option.none(),
    }),
  })
  const TENANT_FROM_FORM =
    '<Form id="config">\n```yaml\n- name: tenant\n  type: string\n  sensitive: true\n  default: tenant-one-SECRET\n```\n</Form>\n\n<HeldLogin id="cloud" tenants={[{ role: "prod", id: "{{ .inputs.tenant }}" }]} inputsId="config" />'
  const changesTenantTwice = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    yield* rb.until("cloud", "Found")
    yield* rb.act("cloud", { _tag: "Confirm" })
    yield* rb.until("cloud", "Ready")
    for (const tenant of ["tenant-two-SECRET", "tenant-three-SECRET"]) {
      yield* rb.set("config", { tenant })
      yield* rb.run("config")
    }
    return yield* rb.close
  })
  const readyAgain = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.until("cloud", "Ready")
    const person = yield* rb.credential("cloud")
    const agent = yield* Effect.provideService(rb.credential("cloud"), Caller, { origin: "agent" })
    return { person, agent, events: yield* rb.close }
  })
  const publishedIn = (events: ReadonlyArray<EventEnvelope>) =>
    events.filter(({ event }) => event._tag === "OutputsPublished")

  it("hides a sensitive role id that only the account output holds, changed twice, in a session opened again", async () => {
    const on = machine(TENANT_FROM_FORM)
    const providers = { cloud: outputtingAccount("tenant-two-SECRET") }
    await start(on, changesTenantTwice, { providers, registry: WITH_TENANTS })

    const again = await start(on, readyAgain, {
      providers,
      registry: WITH_TENANTS,
      settings: { agentAccess: true },
    })
    expect(publishedIn(again.events)).not.toEqual([])
    expect(JSON.stringify(again)).not.toContain("tenant-two-SECRET")
    expect(inClear(on.database, "tenant-two-SECRET")).toBe(false)
  })

  it("hides a sensitive value that only the account output holds once its source block is reset, and in the session opened again", async () => {
    const on = machine(
      '<Run id="keys" command="tenant" outputs={["secretTenant"]} />\n\n<CloudLogin id="cloud" sources={["env", { block: "keys" }]} account="111" role="Admin" />',
    )
    const providers = {
      cloud: (): ScriptedProvider => ({
        ...cloud(() => true)(),
        env: outputtingAccount("held-tenant-SECRET")().env!,
      }),
    }
    const reset = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        yield* rb.run("keys")
        yield* rb.reset("keys")
        const view = yield* rb.credential("cloud")
        yield* rb.close
        return view
      }),
      { providers },
    )
    expect(JSON.stringify(reset)).not.toContain("held-tenant-SECRET")

    const again = await start(on, readyAgain, { providers, settings: { agentAccess: true } })
    expect(publishedIn(again.events)).not.toEqual([])
    expect(JSON.stringify(again)).not.toContain("held-tenant-SECRET")
    expect(inClear(on.database, "held-tenant-SECRET")).toBe(false)
  })

  it("saves no role id that neither the block nor its outputs show any more", async () => {
    const on = machine(TENANT_FROM_FORM)
    await start(on, changesTenantTwice, {
      providers: { cloud: outputtingAccount("home") },
      registry: WITH_TENANTS,
    })
    expect(savedLogins(on)).toHaveLength(1)
    expect(JSON.stringify(savedLogin(on).payload)).not.toContain("tenant-two-SECRET")
  })

  it("brings a Ready login back Ready once trusted, its provider finding it in the values it gave", async () => {
    const on = machine(PINNED)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    expect(inClear(on.database, "tok-SECRET")).toBe(false)

    const calls: ProviderCall[] = []
    const state = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Ready")),
      { providers: { cloud: inSavedValues }, calls },
    )
    expect(state).toMatchObject({ _tag: "Ready", source: "env", identity: WHO })
    expect(detectedIn(calls)).toEqual([["values"]])
  })

  it.each([
    ["keeps the saved login of a block closed while Ready", false, 1, "values"],
    ["keeps no saved login of a block closed during a sign-in to a target", true, 0, "env"],
  ] as const)("%s", async (_case, signsInTo, saved, looks) => {
    const reaching = (): ScriptedProvider => ({
      ...inEnvironment(),
      info: {
        ...CLOUD_INFO,
        levels: CLOUD_INFO.levels.map((level) =>
          level.name === "role" ? { ...level, reach: true } : level,
        ),
      },
      targets: () => Effect.succeed([{ id: "ReadOnly", name: "ReadOnly" }]),
      select: () =>
        Effect.fail(
          new CredentialError({
            kind: "interactionRequired",
            message: "Sign in first.",
            interaction: { level: "role", id: "ReadOnly", name: "ReadOnly" },
          }),
        ),
      signInTo: () => Stream.concat(Stream.make({ _tag: "Waiting" } as const), Stream.never),
    })
    const on = machine('<CloudLogin id="cloud" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Found")
        yield* rb.act("cloud", { _tag: "Confirm" })
        yield* rb.until("cloud", "Ready")
        if (signsInTo) {
          yield* rb.act("cloud", { _tag: "ChangeTarget", level: "role" })
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "SignInTo", level: "role", id: "ReadOnly" })
          yield* rb.until("cloud", "SigningInTo")
        }
        yield* rb.close
      }),
      { providers: { cloud: reaching } },
    )
    expect(on.database.events().filter(({ kind }) => kind === "credential")).toHaveLength(saved)

    const calls: ProviderCall[] = []
    await start(
      on,
      Effect.flatMap(open, (rb) =>
        Effect.race(rb.until("cloud", "Ready"), rb.until("cloud", "Found")),
      ),
      { providers: { cloud: cloud(() => true) }, calls },
    )
    expect(detectedIn(calls)).toEqual([[looks]])
  })

  const UNCHECKED = [
    "network",
    "timedOut",
    "tlsError",
    "toolMissing",
    "notConfigured",
    "providerFailed",
    "unsupportedProtocolVersion",
  ] as const satisfies ReadonlyArray<CredentialErrorKind>
  const REFUSED = CredentialErrorKind.literals.filter(
    (kind) => !(UNCHECKED as ReadonlyArray<CredentialErrorKind>).includes(kind),
  )

  const failsToCheck =
    (kind: CredentialErrorKind, script: Partial<ScriptedProvider> = {}) =>
    (): ScriptedProvider => ({
      ...inEnvironment(),
      detect: (sources) =>
        sources.some((source) => source.kind === "values")
          ? Effect.fail(new CredentialError({ kind, message: "The check could not be made." }))
          : Effect.succeed(Option.none()),
      ...script,
    })

  it("keeps a saved login Ready, with the identity and values it had, when the check of it could not be made", async () => {
    for (const kind of UNCHECKED) {
      const on = machine(PINNED)
      await start(on, signedIn, { providers: { cloud: inEnvironment } })
      const calls: ProviderCall[] = []
      const state = await start(
        on,
        Effect.flatMap(open, (rb) =>
          Effect.race(rb.until("cloud", "Ready"), rb.until("cloud", "SignedOut")),
        ),
        { providers: { cloud: failsToCheck(kind) }, calls },
      )
      expect({ kind, state: state._tag }).toEqual({ kind, state: "Ready" })
      expect(state).toMatchObject({ identity: WHO, source: "env" })
      expect({ kind, detected: detectedIn(calls) }).toEqual({ kind, detected: [["values"]] })
      expect(on.database.events().filter(({ kind: saved }) => saved === "credential")).toHaveLength(
        1,
      )
    }
  })

  const UNPINNED =
    "The saved sign-in could not be checked, and it was not saved under what the block pins now. Sign in again."

  const savedLogin = (on: Machine) => {
    const row = on.database.events().find(({ kind }) => kind === "credential")
    if (row === undefined) throw new Error("The login was not saved.")
    const payload = JSON.parse(Option.getOrThrow(testPlaintext(row.payload))) as object
    return { row, payload }
  }

  const reopenedOffline = (on: Machine, script: Partial<ScriptedProvider> = {}) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        const state = yield* Effect.race(rb.until("cloud", "Ready"), rb.until("cloud", "SignedOut"))
        return state._tag === "SignedOut" ? state.lastError?.message : state._tag
      }),
      { providers: { cloud: failsToCheck("network", script) } },
    )

  it.each([
    ["another account", '<CloudLogin id="cloud" account="222" role="Admin" />'],
    ["no pin", '<CloudLogin id="cloud" />'],
  ])(
    "signs out a saved login it could not check when the block now pins %s, and drops the row",
    async (_, block) => {
      const on = machine(PINNED)
      await start(on, signedIn, { providers: { cloud: inEnvironment } })
      expect(savedLogin(on).payload).toHaveProperty("pins", { account: "111", role: "Admin" })
      on.files[RUNBOOK] = block
      expect(await reopenedOffline(on)).toBe(UNPINNED)
      expect(on.database.events().filter(({ kind }) => kind === "credential")).toEqual([])
    },
  )

  it("keeps a saved login it could not check when the row holds the block's pins in another order", async () => {
    const on = machine(PINNED)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    const { row, payload } = savedLogin(on)
    on.database.put({
      ...row,
      payload: testCiphertext(
        JSON.stringify({ ...payload, pins: { role: "Admin", account: "111" } }),
      ),
    })
    expect(await reopenedOffline(on)).toBe("Ready")
  })

  const confirmedLogin = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    yield* rb.until("cloud", "Found")
    yield* rb.act("cloud", { _tag: "Confirm" })
    yield* rb.until("cloud", "Ready")
  })

  it.each([
    ["signs out", "pins a target", PINNED, UNPINNED],
    ["keeps", "pins nothing", '<CloudLogin id="cloud" />', "Ready"],
  ])(
    "%s a login saved without pins that it could not check when the block %s",
    async (_, __, block, expected) => {
      const on = machine(block)
      await start(on, block === PINNED ? signedIn : confirmedLogin, {
        providers: { cloud: inEnvironment },
      })
      const { row, payload } = savedLogin(on)
      on.database.put({
        ...row,
        payload: testCiphertext(JSON.stringify({ ...payload, pins: undefined })),
      })
      expect(await reopenedOffline(on)).toBe(expected)
    },
  )

  it("signs out when a form changes the pinned account and the login cannot be checked", async () => {
    const on = machine(
      `${FORM}\n\n<CloudLogin id="cloud" account="{{ .outputs.form.region }}" role="Admin" />`,
    )
    const said = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "111", token: "form-SECRET" })
        yield* rb.run("form")
        yield* rb.until("cloud", "Ready")
        yield* rb.set("form", { region: "222" })
        yield* rb.run("form")
        const state = yield* rb.until("cloud", "SignedOut")
        return state._tag === "SignedOut" ? state.lastError?.message : state._tag
      }),
      {
        providers: {
          cloud: (): ScriptedProvider => ({
            ...inEnvironment(),
            detect: (sources, constraints) =>
              sources.some((source) => source.kind === "values")
                ? Effect.fail(new CredentialError({ kind: "network", message: "Offline." }))
                : inEnvironment().detect!(sources, constraints),
          }),
        },
      },
    )
    expect(said).toBe(UNPINNED)
  })

  it("saves no pins with a login made under a sensitive pin, and signs out when it could not check it", async () => {
    const on = machine(
      `${FORM}\n\n<CloudLogin id="cloud" account="{{ .outputs.form.token }}" role="Admin" />`,
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1", token: "111" })
        yield* rb.run("form")
        yield* rb.until("cloud", "Ready")
      }),
      { providers: { cloud: inEnvironment } },
    )
    expect(savedLogin(on).payload).not.toHaveProperty("pins")
    expect(await reopenedOffline(on)).toBe(UNPINNED)
  })

  const OTHER: Identity = { ...WHO, principal: "arn:cloud::222:role/Admin" }

  const byPin =
    (asked: Array<unknown>, { offline = false, both = false } = {}) =>
    (): ScriptedProvider => ({
      ...inEnvironment(),
      detect: (sources, constraints) => {
        const account = constraints.pins?.account
        asked.push(account)
        if (offline && sources.some(({ kind }) => kind === "values"))
          return Effect.fail(new CredentialError({ kind: "network", message: "Offline." }))
        const identity =
          account === undefined || account === "111"
            ? WHO
            : both && sources.some(({ kind }) => kind === "env")
              ? OTHER
              : undefined
        return Effect.succeed(
          Option.fromUndefinedOr(identity && { identity, source: "env" as const }),
        )
      },
    })

  const BY_ACCOUNT = `${FORM}\n\n<CloudLogin id="cloud" account="{{ .inputs.region }}" role="Admin" inputsId="form" />`
  const BY_SETTING = `${FORM}\n\n<CloudLogin id="cloud" account="111" role="Admin" region="{{ .inputs.region }}" inputsId="form" />`

  const editedAfterSubmit = (edit = true) =>
    Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      yield* rb.set("form", { region: "111", token: "form-SECRET" })
      yield* rb.run("form")
      yield* rb.until("cloud", "Ready")
      if (edit) yield* rb.set("form", { region: "222" })
    })

  const openedAgain = Effect.gen(function* () {
    const rb = yield* open
    const state = yield* Effect.race(rb.until("cloud", "Ready"), rb.until("cloud", "SignedOut"))
    return {
      rb,
      signedIn: state._tag === "Ready" ? state.identity.principal : state._tag,
      region: valuesOf((yield* rb.form("form")).fields).region,
      says: (yield* rb.credential("cloud")).instruction?.map((part) =>
        part.kind === "text" ? part.markdown : part.kind,
      ),
    }
  })

  it.each([
    ["pin", "made", BY_ACCOUNT, false, []],
    ["pin", "offline", BY_ACCOUNT, true, []],
    ["setting", "made", BY_SETTING, false, ["Signs in to 111."]],
    ["setting", "offline", BY_SETTING, true, ["Signs in to 111."]],
  ])(
    "keeps a sign-in to the values last submitted when a later edit was not (%s, the check %s)",
    async (_, __, block, offline, says) => {
      const on = machine(block)
      await start(on, editedAfterSubmit(), { providers: { cloud: byPin([]) } })
      const asked: unknown[] = []
      const again = { providers: { cloud: byPin(asked, { offline }) } }
      const reopened = await start(
        on,
        Effect.gen(function* () {
          const { rb, ...seen } = yield* openedAgain
          yield* rb.reset("form")
          return seen
        }),
        again,
      )
      expect(reopened).toEqual({
        signedIn: WHO.principal,
        region: { _tag: "Shown", value: "222" },
        says,
      })
      const { rb: _rb, ...reset } = await start(on, openedAgain, again)
      expect(reset).toEqual({
        signedIn: WHO.principal,
        region: { _tag: "Shown", value: "222" },
        says,
      })
      expect(asked).not.toContain("222")
      expect(savedLogin(on).row.kind).toBe("credential")
    },
  )

  it("keeps a sign-in to the values last submitted where the environment has a login for the edited account too", async () => {
    const on = machine(BY_ACCOUNT)
    const providers = { cloud: byPin([], { both: true }) }
    await start(on, editedAfterSubmit(), { providers })
    const { signedIn: principal } = await start(on, openedAgain, { providers })
    expect(principal).toBe(WHO.principal)
  })

  it("signs in to the edit once it is submitted after the session opened again", async () => {
    const on = machine(BY_ACCOUNT)
    await start(on, editedAfterSubmit(), { providers: { cloud: byPin([]) } })
    const asked: unknown[] = []
    await start(
      on,
      Effect.gen(function* () {
        const { rb, signedIn: principal } = yield* openedAgain
        expect(principal).toBe(WHO.principal)
        expect(asked).not.toContain("222")
        yield* rb.run("form")
        yield* rb.until("cloud", "SignedOut")
      }),
      { providers: { cloud: byPin(asked) } },
    )
    expect(asked).toContain("222")
  })

  it("takes the form's values as submitted from a session saved without the submitted ones", async () => {
    const on = machine(BY_ACCOUNT)
    await start(on, editedAfterSubmit(), { providers: { cloud: byPin([]) } })
    const row = on.database.events().find(({ kind }) => kind === "values")!
    const payload = JSON.parse(Option.getOrThrow(testPlaintext(row.payload))) as object
    expect(payload).toHaveProperty("submitted")
    on.database.put({
      ...row,
      payload: testCiphertext(JSON.stringify({ ...payload, submitted: undefined })),
    })
    const asked: unknown[] = []
    await start(on, openedAgain, { providers: { cloud: byPin(asked) } })
    expect(asked).toContain("222")
  })

  it("reopens as before when nothing was edited since the Submit", async () => {
    const on = machine(BY_ACCOUNT)
    await start(on, editedAfterSubmit(false), { providers: { cloud: byPin([]) } })
    const asked: unknown[] = []
    const { rb: _rb, ...seen } = await start(on, openedAgain, {
      providers: { cloud: byPin(asked) },
    })
    expect(seen).toEqual({
      signedIn: WHO.principal,
      region: { _tag: "Shown", value: "111" },
      says: [],
    })
    expect(asked).toEqual(["111"])
    const row = on.database.events().find(({ kind }) => kind === "values")!
    expect(JSON.parse(Option.getOrThrow(testPlaintext(row.payload)))).not.toHaveProperty(
      "submitted",
    )
  })

  it("detects anew, and forgets the saved login, when the provider refuses it or fails in a way that says nothing of the check", async () => {
    expect(REFUSED).toContain("notSignedIn")
    expect(REFUSED).toContain("accessDenied")
    for (const kind of REFUSED) {
      const on = machine(PINNED)
      await start(on, signedIn, { providers: { cloud: inEnvironment } })
      const calls: ProviderCall[] = []
      const state = await start(
        on,
        Effect.flatMap(open, (rb) => rb.until("cloud", "SignedOut")),
        { providers: { cloud: failsToCheck(kind) }, calls },
      )
      expect({ kind, state: state._tag }).toEqual({ kind, state: "SignedOut" })
      expect({ kind, detected: detectedIn(calls) }).toEqual({
        kind,
        detected: [["values"], ["env"]],
      })
      expect(on.database.events().filter(({ kind: saved }) => saved === "credential")).toEqual([])
    }
  })

  const failed = (kind: CredentialErrorKind) =>
    Effect.fail(new CredentialError({ kind, message: "It could not be done." }))
  const refusal = failed("notSignedIn")
  const findsElsewhere = (identity: Identity) =>
    Effect.succeed(Option.some({ identity, source: "env" }))
  const savedLoginsOf = (on: Machine) =>
    on.database.events().flatMap(({ kind, block }) => (kind === "credential" ? [block] : []))

  it.each([
    ["Detecting", false, { elsewhere: Effect.never }],
    ["Found", false, { elsewhere: findsElsewhere(WHO) }],
    ["Confirming", true, { elsewhere: findsElsewhere(WHO), env: Effect.never }],
    ["ChoosingTarget", true, { elsewhere: findsElsewhere({ ...WHO, targets: {} }) }],
    ["SignedOut", false, { elsewhere: Effect.succeed(Option.none()) }],
    ["Unavailable", false, { elsewhere: failed("toolMissing") }],
  ] satisfies ReadonlyArray<
    [
      CredentialStateTag,
      boolean,
      Partial<ScriptedProvider> & {
        readonly elsewhere: ReturnType<NonNullable<ScriptedProvider["detect"]>>
      },
    ]
  >)(
    "forgets a saved login its provider refused when the session is closed while the block is then %s",
    async (shows, confirms, { elsewhere, ...script }) => {
      const on = machine('<CloudLogin id="cloud" />')
      await start(on, confirmedLogin, { providers: { cloud: inEnvironment } })
      expect(savedLoginsOf(on)).toEqual(["cloud"])
      const refuses = (): ScriptedProvider => ({
        ...inEnvironment(),
        targets: () => Effect.succeed([{ id: "111", name: "acct-111" }]),
        detect: (sources) => (sources.some(({ kind }) => kind === "values") ? refusal : elsewhere),
        ...script,
      })
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          if (confirms) {
            yield* rb.until("cloud", "Found")
            yield* rb.act("cloud", { _tag: "Confirm" })
          }
          yield* eventually(
            rb.credential("cloud"),
            ({ credential, checkingSavedLogin }) =>
              credential?._tag === shows && checkingSavedLogin !== true,
          )
          yield* rb.close
        }),
        { providers: { cloud: refuses } },
      )
      expect(await reopenedOffline(on, { env: refusal })).toBeUndefined()
      expect(savedLoginsOf(on)).toEqual([])
    },
  )

  const heldLater = (later: () => Partial<ScriptedProvider>) => ({
    ...heldByCloud,
    providers: {
      cloud: (): ScriptedProvider => {
        const held = heldByCloud.providers.cloud()
        return {
          ...held,
          env: Effect.suspend(() => later().env ?? Effect.succeed(CLOUD_ENV)),
          detect: (...asked) => (later().detect ?? held.detect!)(...asked),
          select: (...asked) => (later().select ?? held.select!)(...asked),
        }
      },
    },
  })
  const cancelledSwitch = (
    on: Machine,
    later: Partial<ScriptedProvider>,
    ends: CredentialStateTag,
  ) => {
    let script: Partial<ScriptedProvider> = {}
    return start(
      on,
      Effect.gen(function* () {
        const rb = yield* holdingLogin("Switching")
        script = later
        yield* rb.act("cloud", { _tag: "Cancel" })
        yield* rb.until("cloud", ends)
        yield* rb.close
      }),
      heldLater(() => script),
    )
  }
  const heldOffline = heldLater(() => ({ detect: () => failed("network") }))

  it.each([
    ["ChoosingTarget", {}],
    ["Unavailable", { select: () => failed("toolMissing") }],
  ] satisfies ReadonlyArray<[CredentialStateTag, Partial<ScriptedProvider>]>)(
    "forgets a held login its provider refuses after Switch host and Cancel, when the session is closed while the block is then %s",
    async (ends, script) => {
      const on = machine(loginWith("Switching", ' account="111"'))
      await cancelledSwitch(on, { env: refusal, detect: () => refusal, ...script }, ends)
      expect(savedLoginsOf(on)).toEqual([])
      expect(await start(on, openedAndTrusted, heldOffline)).toMatchObject({ _tag: "SignedOut" })
    },
  )

  it("keeps a held login it could not look for again after Switch host and Cancel, when the session is closed at the choice that is left", async () => {
    const on = machine(loginWith("Switching", ' account="111"'))
    await cancelledSwitch(on, { env: refusal, detect: () => failed("network") }, "ChoosingTarget")
    expect(savedLoginsOf(on)).toEqual(["cloud"])
    expect(await start(on, openedAndTrusted, heldOffline)).toMatchObject({
      _tag: "Ready",
      identity: ON_GITHUB,
    })
  })

  it("hands a Reload no held login its provider refused after Switch host and Cancel", async () => {
    const block = loginWith("Switching", ' account="111"')
    const on = machine(block)
    let script: Partial<ScriptedProvider> = {}
    const state = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* holdingLogin("Switching")
        script = { env: refusal, detect: () => refusal, select: () => Effect.never }
        yield* rb.act("cloud", { _tag: "Cancel" })
        yield* settle
        expect(savedLoginsOf(on)).toEqual([])
        script = { detect: () => failed("network") }
        on.files[RUNBOOK] = block.replace(' role="Admin"', ' role="Admin" region="222"')
        yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")
        return yield* cloudEnds(rb)
      }),
      heldLater(() => script),
    )
    expect(state).toMatchObject({ _tag: "SignedOut" })
  })

  it("keeps a saved login when the session is closed after an edit took away the source it came from", async () => {
    const block = '<CloudLogin id="cloud" />'
    const on = machine(block)
    await start(on, confirmedLogin, { providers: { cloud: inEnvironment } })
    on.files[RUNBOOK] = '<CloudLogin id="cloud" sources={[]} named={["work"]} />'
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Found")
        yield* rb.close
      }),
      { providers: { cloud: cloud((source) => source.kind === "named") } },
    )
    expect(savedLoginsOf(on)).toEqual(["cloud"])
    on.files[RUNBOOK] = block
    expect(await reopenedOffline(on)).toBe("Ready")
  })

  const withAccountOutput = Effect.succeed({
    ...CLOUD_ENV,
    values: [
      ...CLOUD_ENV.values,
      {
        name: "account",
        value: Redacted.make("111"),
        sensitive: false,
        to: ["output"],
        file: false,
      },
    ],
  } satisfies CredentialEnv)
  const TWO_LOGINS = `<CloudLogin id="first" account="111" role="Admin" />\n\n<CloudLogin id="cloud" account="{{ .outputs.first.account }}" role="Admin" />`

  it.each([
    ["before its check has ended", PINNED, "", "Detecting"],
    ["before its check began", TWO_LOGINS, "", undefined],
    ["in a session that was never trusted", PINNED, "\n\nMore words.\n", undefined],
  ] as const)(
    "keeps a saved login when the session is closed %s",
    async (_, runbook, edit, shows) => {
      const on = machine(runbook)
      const signsIn = (): ScriptedProvider => ({ ...inEnvironment(), env: withAccountOutput })
      await start(on, signedIn, { providers: { cloud: signsIn } })
      on.files[RUNBOOK] += edit
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          expect(rb.view.trust.trusted).toBe(edit === "")
          yield* settle
          expect((yield* rb.credential("cloud")).credential?._tag).toBe(shows)
          yield* rb.close
        }),
        { providers: { cloud: () => ({ ...signsIn(), detect: () => Effect.never }) } },
      )
      expect(savedLoginsOf(on)).toContain("cloud")
      expect(await reopenedOffline(on)).toBe("Ready")
    },
  )

  it("does not take up a saved login whose check lands on another account and cannot select the saved one again", async () => {
    const on = machine(PINNED)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    const calls: ProviderCall[] = []
    const elsewhere: Identity = {
      ...WHO,
      targets: { account: { id: "222", name: "acct-222" }, role: WHO.targets.role! },
    }
    const state = await start(
      on,
      Effect.flatMap(open, (rb) =>
        Effect.race(rb.until("cloud", "Ready"), rb.until("cloud", "SignedOut")),
      ),
      {
        providers: {
          cloud: (): ScriptedProvider => ({
            ...cloud((source) => source.kind === "values", elsewhere)(),
            select: () =>
              Effect.fail(new CredentialError({ kind: "network", message: "Offline." })),
          }),
        },
        calls,
      },
    )
    expect(state._tag).toBe("SignedOut")
    expect(calls.filter(({ method }) => method === "select")).toHaveLength(1)
    expect(detectedIn(calls)).toEqual([["values"], ["env"]])
  })

  const SOMEBODY_ELSE = { ...WHO, principal: "arn:cloud::111:role/Other" }
  const unreachable = Effect.fail(new CredentialError({ kind: "network", message: "Offline." }))

  it.each([
    ["someone else's", "can't be read", SOMEBODY_ELSE, unreachable, "SignedOut"],
    ["someone else's", "can be read", SOMEBODY_ELSE, Effect.succeed(CLOUD_ENV), "SignedOut"],
    ["the same person's", "can't be read", WHO, unreachable, "Ready"],
    ["the same person's", "can be read", WHO, Effect.succeed(CLOUD_ENV), "Ready"],
  ] as const)(
    "takes up a saved login only when its values find the same person: %s, where env %s",
    async (_case, _env, identity, env, ends) => {
      const on = machine(PINNED)
      await start(on, signedIn, { providers: { cloud: inEnvironment } })
      const calls: ProviderCall[] = []
      const state = await start(
        on,
        Effect.flatMap(open, (rb) =>
          Effect.race(rb.until("cloud", "Ready"), rb.until("cloud", "SignedOut")),
        ),
        {
          providers: {
            cloud: (): ScriptedProvider => ({
              ...cloud((source) => source.kind === "values", identity)(),
              env,
            }),
          },
          calls,
        },
      )
      expect(state._tag).toBe(ends)
      expect(detectedIn(calls)).toEqual(ends === "Ready" ? [["values"]] : [["values"], ["env"]])
      expect(
        calls.map(({ method }) => method).filter((m) => m === "detect" || m === "signOut"),
      ).toEqual(ends === "Ready" ? ["detect"] : ["detect", "signOut", "detect"])
    },
  )

  it("gives the first run after such a resume the login it had, and the block stays Ready", async () => {
    const on = machine(`${PINNED}\n\n<Echo id="echo" envFrom={["cloud"]} />`)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    const offline = failsToCheck("network", {
      env: Effect.fail(new CredentialError({ kind: "notSignedIn", message: "Sign in first." })),
    })
    const after = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.until("cloud", "Ready")
        yield* rb.run("echo")
        return { echo: yield* rb.task("echo"), cloud: yield* rb.credential("cloud") }
      }),
      { providers: { cloud: offline } },
    )
    expect(after.echo.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(after.echo.outputs).toEqual({ account: { _tag: "Shown", value: "111" } })
    expect(after.cloud.credential).toMatchObject({ _tag: "Ready", identity: WHO })
  })

  describe("a saved login's values", () => {
    const ROUTED: CredentialEnv = {
      values: [
        {
          name: "CLOUD_TOKEN",
          value: Redacted.make("tok-SECRET"),
          sensitive: true,
          to: ["env"],
          file: false,
        },
        {
          name: "CLOUD_ACCOUNT",
          value: Redacted.make("111"),
          sensitive: false,
          to: ["env", "output"],
          file: false,
        },
        {
          name: "token",
          value: Redacted.make("tok-SECRET"),
          sensitive: true,
          to: ["output"],
          file: false,
        },
        {
          name: "account",
          value: Redacted.make("/state/cloud/credentials.json"),
          sensitive: false,
          to: ["output"],
          file: true,
        },
      ],
      expiresAt: Option.none(),
    }
    const routed = (): ScriptedProvider => ({ ...inEnvironment(), env: Effect.succeed(ROUTED) })
    const offline = (): ScriptedProvider => ({
      ...routed(),
      detect: (sources) =>
        sources.some((source) => source.kind === "values")
          ? Effect.fail(new CredentialError({ kind: "network", message: "Offline." }))
          : Effect.succeed(Option.none()),
    })

    const savedRouting = (on: Machine) => {
      const row = on.database.events().find(({ kind }) => kind === "credential")
      if (row === undefined) throw new Error("The login was not saved.")
      const saved = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            values: Schema.Record(
              Schema.String,
              Schema.Struct({ to: Schema.Array(Schema.String), file: Schema.Boolean }),
            ),
          }),
        ),
      )(Option.getOrThrow(testPlaintext(row.payload)))
      return Object.fromEntries(
        Object.entries(saved.values).map(([name, { to, file }]) => [
          name,
          { to: [...to].sort(), file },
        ]),
      )
    }
    const WHERE = {
      CLOUD_TOKEN: { to: ["env"], file: false },
      CLOUD_ACCOUNT: { to: ["env", "output"], file: false },
      token: { to: ["output"], file: false },
      account: { to: ["output"], file: true },
    }

    it("are saved with where each goes and which is a file, and saved again as they were after a start that could not check them", async () => {
      const on = machine(PINNED)
      await start(on, signedIn, { providers: { cloud: routed } })
      expect(savedRouting(on)).toEqual(WHERE)
      await start(
        on,
        Effect.flatMap(open, (rb) => rb.until("cloud", "Ready")),
        { providers: { cloud: offline } },
      )
      expect(savedRouting(on)).toEqual(WHERE)
    })

    it("give a block that could not check its saved login the outputs it had, and a run the environment it had", async () => {
      const on = machine(`${PINNED}\n\n<Echo id="echo" envFrom={["cloud"]} />`)
      await start(on, signedIn, { providers: { cloud: routed } })
      const after = await start(
        on,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* open
          yield* rb.until("cloud", "Ready")
          yield* rb.run("echo")
          return yield* engine.getOutputs({ session: rb.view.session })
        }),
        {
          providers: {
            cloud: () => ({
              ...offline(),
              env: Effect.fail(
                new CredentialError({ kind: "notSignedIn", message: "Sign in first." }),
              ),
            }),
          },
        },
      )
      expect(after).toEqual({
        cloud: {
          account: { _tag: "Shown", value: "/state/cloud/credentials.json" },
          token: { _tag: "Hidden" },
        },
        echo: { account: { _tag: "Shown", value: "111" } },
      })
    })
  })

  it("saves what a step is given of an unmarked output that holds a secret of the login as a secret", async () => {
    const on = machine(
      `${PINNED}\n\n<Run id="deploy" command="deploy" env={{ TARGET: "{{ .outputs.cloud.account }}" }} />`,
    )
    const naming = (): ScriptedProvider => ({
      ...inEnvironment(),
      env: Effect.succeed({
        ...CLOUD_ENV,
        values: [
          ...CLOUD_ENV.values,
          {
            name: "account",
            value: Redacted.make("acct tok-SECRET held"),
            sensitive: false,
            to: ["output"],
            file: false,
          },
        ],
      }),
    })
    await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        yield* engine.enterOutputs({
          session: rb.view.session,
          block: blockId("deploy"),
          outputs: [{ block: blockId("cloud"), key: "account", value: "acct-TYPED" }],
        })
      }),
      { providers: { cloud: naming } },
    )
    const saved = on.database.events().find((row) => row.kind === "entered")
    if (saved === undefined) throw new Error("What the step was given was not saved.")
    expect(JSON.parse(Option.getOrThrow(testPlaintext(saved.payload)))).toEqual({
      outputs: { cloud: { account: { value: "acct-TYPED", sensitive: true } } },
    })
  })

  it("still hides, in the reopened session, an unmarked output that holds a secret of the login, also where the login can't be read again", async () => {
    const naming = (): ScriptedProvider => ({
      ...inEnvironment(),
      env: Effect.succeed({
        ...CLOUD_ENV,
        values: CLOUD_ENV.values.map((value) =>
          value.name === "CLOUD_ACCOUNT"
            ? { ...value, name: "account", value: Redacted.make("tok-SECRET"), to: ["output"] }
            : value,
        ),
      }),
    })
    const unread = (): ScriptedProvider => ({
      ...naming(),
      detect: () => Effect.fail(new CredentialError({ kind: "network", message: "Offline." })),
      env: Effect.fail(new CredentialError({ kind: "notSignedIn", message: "Sign in first." })),
    })
    for (const again of [naming, unread]) {
      const on = machine(PINNED)
      await start(on, signedIn, { providers: { cloud: naming } })
      const outputs = await start(
        on,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "Ready")
          return yield* engine.getOutputs({ session: rb.view.session })
        }),
        { providers: { cloud: again } },
      )
      expect(outputs).toEqual({ cloud: { account: { _tag: "Hidden" } } })
    }
  })

  it("brings a login that has no role back Ready once trusted, without listing a role", async () => {
    const on = machine('<CloudLogin id="cloud" account="111" />')
    await start(on, signedIn, {
      providers: { cloud: withoutRole((source) => source.kind === "env") },
    })

    const calls: ProviderCall[] = []
    const state = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Ready")),
      {
        providers: {
          cloud: withoutRole((source) => source.kind === "values" && source.from === "cloud"),
        },
        calls,
      },
    )
    expect(state).toMatchObject({ _tag: "Ready", source: "env" })
    expect(detectedIn(calls)).toEqual([["values"]])
    expect(calls.filter(({ method }) => method === "targets")).toEqual([])
  })

  it("reads a form as the session saved it once submitted, so an edit not submitted after a resume starts nothing over", async () => {
    const on = machine(
      [
        FORM,
        '<CloudLogin id="cloud" account="111" role="Admin" region="{{ .inputs.region }}" inputsId="form" />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        yield* rb.until("cloud", "Ready")
      }),
      { providers: { cloud: inEnvironment } },
    )
    const log = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.until("cloud", "Ready")
        yield* rb.set("form", { region: "us-" })
        const resumed = yield* rb.credential("cloud")
        expect(resumed.status).toEqual({ _tag: "Done", outcome: "success" })
        expect(resumed.instruction).toEqual([
          { kind: "text", markdown: "Signs in to eu-west-1.", tree: expect.anything() },
        ])
        return yield* rb.close
      }),
      { providers: { cloud: inSavedValues } },
    )
    expect(log.filter(({ event }) => event._tag === "CredentialStartedOver")).toEqual([])
  })

  it("links a field to the sign-in's current item again, as the session left it", async () => {
    const registry = {
      ...REGISTRY,
      CloudLogin: {
        ...REGISTRY.CloudLogin,
        suggests: () => ({
          lists: { account: { from: "targets" as const, current: { id: "account" } } },
        }),
      },
    }
    const account = {
      name: "account",
      value: Redacted.make("111"),
      sensitive: false,
      to: ["output" as const],
      file: false,
    }
    const naming = (provider: () => ScriptedProvider) => ({
      cloud: () => ({
        ...provider(),
        env: Effect.succeed({ ...CLOUD_ENV, values: [...CLOUD_ENV.values, account] }),
      }),
    })
    const suggest = { provider: "cloud", list: "account", value: "id", prefill: "current" }
    const fields = JSON.stringify([{ name: "Account", type: "string", suggest }])
    const on = machine(
      `${PINNED}\n\n<Form id="form" suggestFrom={["cloud"]}>\n\`\`\`yaml\n${fields}\n\`\`\`\n</Form>`,
    )
    const [first, resumed] = [
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "Ready")
          yield* rb.run("form")
          return yield* rb.form("form")
        }),
        { registry, providers: naming(inEnvironment) },
      ),
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.until("cloud", "Ready")
          return yield* rb.form("form")
        }),
        { registry, providers: naming(inSavedValues) },
      ),
    ]
    expect(first.fields).toEqual([
      expect.objectContaining({
        linkedDefault: true,
        resolvedValue: { _tag: "Shown", value: "111" },
      }),
    ])
    expect(resumed.fields).toEqual(first.fields)
    expect(resumed.status).toEqual({ _tag: "Done", outcome: "success" })
  })

  it.each([
    ["left alone", "other", undefined, "{{ .outputs.other.account }}", "Waiting"],
    ["with a part entered, the sign-in renamed", "other", "part", "part", undefined],
    ["with a part that holds `{{ }}`", "other", "a-{{ x }}", "a-{{ x }}", undefined],
    [
      "with a part entered, the link the same",
      "cloud",
      "part",
      "{{ .outputs.cloud.account }}",
      "Entered",
    ],
  ])("opens a session again with a prefilled field %s", async (_, id, entered, value, part) => {
    const registry = {
      ...REGISTRY,
      CloudLogin: {
        ...REGISTRY.CloudLogin,
        suggests: () => ({
          lists: { account: { from: "targets" as const, current: { id: "account" } } },
        }),
      },
    }
    const suggest = { provider: "cloud", list: "account", value: "id", prefill: "current" }
    const fields = JSON.stringify([{ name: "Account", type: "string", suggest }])
    const pageNaming = (signIn: string) =>
      `<CloudLogin id="${signIn}" detect={false} />\n\n<Form id="form" suggestFrom={["${signIn}"]}>\n\`\`\`yaml\n${fields}\n\`\`\`\n</Form>`
    const on = machine(pageNaming("cloud"))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        if (entered !== undefined)
          yield* rb.enterPart("form", "Account", "outputs.cloud.account", entered)
      }),
      { registry },
    )
    on.files[RUNBOOK] = pageNaming(id)
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        return yield* rb.form("form")
      }),
      { registry },
    )
    const [field] = resumed.fields ?? []
    expect(field?.value).toEqual({ _tag: "Shown", value })
    const [read] = field?.parts?.[0]?.value ?? []
    expect<string | undefined>(read?._tag === "Part" ? read.state._tag : undefined).toBe(part)
  })

  it("brings back with no click a login the person confirmed for a block that pins nothing", async () => {
    const on = machine('<CloudLogin id="cloud" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Found")
        yield* rb.act("cloud", { _tag: "Confirm" })
        yield* rb.until("cloud", "Ready")
      }),
      { providers: { cloud: inEnvironment } },
    )
    const state = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Ready")),
      { providers: { cloud: inSavedValues } },
    )
    expect(state._tag).toBe("Ready")
  })

  describe("while the saved login is checked again (BlockView.checkingSavedLogin)", () => {
    const RUNS = ["one", "two", "three"]
      .map(
        (id) =>
          `<Run id="${id}" command="deploy"${id === "three" ? "" : ' envFrom={["cloud"]}'} />`,
      )
      .join("\n\n")
    const signedInAndOneRun = async (runbook = `${PINNED}\n\n${RUNS}`) => {
      const on = machine(runbook)
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "Ready")
          yield* rb.run("one")
          yield* settle
        }),
        { providers: { cloud: inEnvironment } },
      )
      return on
    }
    const held = (
      gate: Deferred.Deferred<void>,
      { saved = inSavedValues }: { readonly saved?: () => ScriptedProvider } = {},
    ) => ({
      cloud: (): ScriptedProvider => ({
        ...saved(),
        detect: (sources, constraints) =>
          sources.some(({ kind }) => kind === "values")
            ? Effect.andThen(Deferred.await(gate), saved().detect!(sources, constraints))
            : Effect.never,
      }),
    })
    const countedIn = (session: SessionId) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const document = yield* engine.getDocument({ session })
        const ids = document.blocks.flatMap(({ id }) => (id === undefined ? [] : [id]))
        const views = yield* Effect.forEach(ids, (block) => engine.getBlock({ session, block }))
        const steps = countSteps(
          document,
          new Map(views.map((view) => [view.block, view])),
          () => false,
          false,
        )
        return { done: steps.done, next: steps.next?.block.id }
      })
    const listedNow = Effect.flatMap(Engine, (engine) =>
      Effect.map(engine.listSavedSessions({}), ({ sessions }) => sessions[0]?.progress),
    )
    const marked = (rb: Effect.Success<typeof open>) =>
      Effect.map(rb.credential("cloud"), (view) => view.checkingSavedLogin === true)

    it("counts the sign-in as done and goes next to what waits for it, whose status and run still wait", async () => {
      const on = await signedInAndOneRun()
      const gate = Deferred.makeUnsafe<void>()
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          const { session } = rb.view
          expect(yield* marked(rb)).toBe(true)
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Running" })
          const waits = [{ _tag: "WaitingFor", block: "cloud", capability: "env" }]
          expect(yield* rb.status("two")).toMatchObject({ _tag: "Blocked", by: waits })
          expect((yield* rb.start("two"))._tag).not.toBe("Started")
          const during = yield* countedIn(session)
          expect(during).toEqual({ done: 2, next: blockId("two") })
          expect(yield* listedNow).toMatchObject({ done: 2, next: "two" })

          yield* Deferred.succeed(gate, undefined)
          yield* rb.until("cloud", "Ready")
          expect(yield* marked(rb)).toBe(false)
          expect(yield* countedIn(session)).toEqual(during)
          expect(yield* listedNow).toMatchObject({ done: 2, next: "two" })
        }),
        { providers: held(gate) },
      )
    })

    it("counts it from trust on where the session waits for that, and not before", async () => {
      const on = await signedInAndOneRun()
      on.files[RUNBOOK] += "\n\nMore words.\n"
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          expect(rb.view.trust.trusted).toBe(false)
          expect(yield* marked(rb)).toBe(false)
          yield* rb.trust
          expect(yield* marked(rb)).toBe(true)
          expect(yield* countedIn(rb.view.session)).toEqual({ done: 1, next: blockId("one") })
        }),
        { providers: held(Deferred.makeUnsafe()) },
      )
    })

    it("stops counting it once that login is refused, while it still looks for another", async () => {
      const on = await signedInAndOneRun()
      const gate = Deferred.makeUnsafe<void>()
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          expect(yield* marked(rb)).toBe(true)
          yield* Deferred.succeed(gate, undefined)
          yield* eventually(marked(rb), (now) => !now)
          expect((yield* rb.credential("cloud")).credential).toEqual({ _tag: "Detecting" })
          expect(yield* countedIn(rb.view.session)).toEqual({ done: 1, next: blockId("cloud") })
          expect(yield* listedNow).toMatchObject({ done: 1, next: "cloud" })
          const said = (yield* rb.close).flatMap(({ event: { _tag } }) =>
            _tag === "CredentialChanged" || _tag === "SavedLoginRefused" ? [_tag] : [],
          )
          expect(said).toEqual(["CredentialChanged", "SavedLoginRefused"])
        }),
        { providers: held(gate, { saved: findsNothing }) },
      )
    })

    it("stops counting it once the check fails, and counts it again when it looks again", async () => {
      const on = await signedInAndOneRun()
      let opens = 0
      const providers = {
        get cloud(): () => ScriptedProvider {
          if (opens++ === 0) throw new Error("no provider")
          return held(Deferred.makeUnsafe()).cloud
        },
      }
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.until("cloud", "Unavailable")
          expect(yield* marked(rb)).toBe(false)
          yield* rb.act("cloud", { _tag: "CheckAgain" })
          expect((yield* rb.credential("cloud")).credential).toEqual({ _tag: "Detecting" })
          expect(yield* marked(rb)).toBe(true)
        }),
        { providers },
      )
    })

    it("goes on counting it when a value it reads changes and it is checked anew", async () => {
      const PINS_REGION = `${FORM}\n\n<CloudLogin id="cloud" account="111" role="Admin" region="{{ .inputs.region }}" inputsId="form" />`
      const on = machine(PINS_REGION)
      const submit = (region: string) =>
        Effect.gen(function* () {
          const rb = yield* open
          if (!rb.view.trust.trusted) yield* rb.trust
          const before = yield* marked(rb)
          yield* rb.set("form", { region })
          yield* rb.run("form")
          return { rb, before }
        })
      await start(
        on,
        Effect.flatMap(submit("eu-west-1"), ({ rb }) => rb.until("cloud", "Ready")),
        { providers: { cloud: inEnvironment } },
      )
      const marks = await start(
        on,
        Effect.gen(function* () {
          const { rb, before } = yield* submit("us-east-1")
          const { checkingSavedLogin } = yield* eventually(
            rb.credential("cloud"),
            ({ credential }) => credential?._tag === "Detecting",
          )
          return [before, checkingSavedLogin]
        }),
        { providers: held(Deferred.makeUnsafe()) },
      )
      expect(marks).toEqual([true, true])
    })

    describe("where the next step's field starts with the sign-in's current item", () => {
      const registry = {
        ...REGISTRY,
        CloudLogin: {
          ...REGISTRY.CloudLogin,
          suggests: () => ({
            lists: { account: { from: "targets" as const, current: { id: "account" } } },
          }),
        },
        Gen: defineTask({
          name: "Gen",
          since: "0.1.0",
          class: "task",
          props: Schema.Struct({ variables: Schema.Array(ToyField) }),
          children: { kind: "yaml", prop: "variables" },
          references: {},
          ignoredSettings: () => [],
          effects: [],
          outputs: () => ({}),
          run: () => Stream.empty,
          instruction: () => [],
          fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
        }),
      }
      const account = {
        name: "account",
        value: Redacted.make("111"),
        sensitive: false,
        to: ["output" as const],
        file: false,
      }
      const naming = (provider: () => ScriptedProvider) => ({
        cloud: (): ScriptedProvider => ({
          ...provider(),
          env: Effect.succeed({ ...CLOUD_ENV, values: [...CLOUD_ENV.values, account] }),
        }),
      })
      const suggest = { provider: "cloud", list: "account", value: "id", prefill: "current" }
      const yaml = `\`\`\`yaml\n${JSON.stringify([{ name: "Account", type: "string", suggest }])}\n\`\`\``
      const LATER = '<Run id="later" command="deploy" />'
      const PAGES = {
        "a task's own field": `<Gen id="next" suggestFrom={["cloud"]}>\n${yaml}\n</Gen>`,
        "a form the next step reads": `<Form id="form" suggestFrom={["cloud"]}>\n${yaml}\n</Form>\n\n<Run id="next" command="deploy" inputsId="form" />`,
      }

      const reopened = async (
        page: string,
        saved: () => ScriptedProvider,
        { submitted = true }: { submitted?: boolean } = {},
      ) => {
        const on = machine(`${PINNED}\n\n${page}\n\n${LATER}`)
        await start(
          on,
          Effect.gen(function* () {
            const rb = yield* open
            yield* rb.trust
            yield* rb.until("cloud", "Ready")
            for (const id of ["form", "second"])
              if (submitted && page.includes(`<Form id="${id}"`)) yield* rb.run(id)
            yield* settle
          }),
          { registry, providers: naming(inEnvironment) },
        )
        const gate = Deferred.makeUnsafe<void>()
        return start(
          on,
          Effect.gen(function* () {
            const rb = yield* open
            const { session } = rb.view
            expect(yield* marked(rb)).toBe(true)
            const seen = Effect.gen(function* () {
              const { next } = yield* countedIn(session)
              return [next, (yield* listedNow)?.next]
            })
            const during = yield* seen
            yield* Deferred.succeed(gate, undefined)
            yield* eventually(marked(rb), (checking) => !checking)
            yield* settle
            return { during, after: yield* seen }
          }),
          { registry, providers: naming(held(gate, { saved }).cloud) },
        )
      }
      const both = (id: string) => [blockId(id), id]

      for (const [what, page] of Object.entries(PAGES))
        it(`goes next to it while the saved login is checked and after, and to the sign-in once the login is gone: ${what}`, async () => {
          const kept = await reopened(page, inSavedValues)
          expect(kept).toEqual({ during: both("next"), after: both("next") })
          const lost = await reopened(page, findsNothing)
          expect(lost).toEqual({ during: both("next"), after: both("cloud") })
        })

      it("goes next, past forms that read it and were submitted, to the same step during the check and after", async () => {
        const reads = (id: string, field: object) =>
          `<Form id="${id}" inputsId="form">\n\`\`\`yaml\n${JSON.stringify([field])}\n\`\`\`\n</Form>\n\n<Run id="next" command="deploy" inputsId="${id}" />`
        const chained = reads("second", {
          name: "Bucket",
          type: "string",
          default: "logs-{{ .Account }}",
        })
        const form = `<Form id="form" suggestFrom={["cloud"]}>\n${yaml}\n</Form>`
        expect(await reopened(`${form}\n\n${chained}`, inSavedValues)).toEqual({
          during: both("next"),
          after: both("next"),
        })
      })

      it("goes next to a form that was never submitted, during the check and after", async () => {
        const seen = await reopened(PAGES["a form the next step reads"], inSavedValues, {
          submitted: false,
        })
        expect(seen).toEqual({ during: both("form"), after: both("form") })
      })
    })

    it("counts it through a reload that waits for the check, and through the check of a sign-in the reload changed", async () => {
      const on = await signedInAndOneRun()
      const gates = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()]
      let opens = 0
      const provider = () => {
        const good = opens === 0
        return held(gates[opens++]!, good ? {} : { saved: findsNothing }).cloud()
      }
      await start(
        on,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* open
          const { session } = rb.view
          on.files[RUNBOOK] = on.files[RUNBOOK]!.replace('role="Admin"', 'role="Admin" region="eu"')
          const reload = (yield* RunbookReloads).reload(session, "read", "watcher")
          expect(yield* reload).toEqual({ _tag: "Running", blocks: [blockId("cloud")] })
          expect(yield* marked(rb)).toBe(true)
          yield* Deferred.succeed(gates[0]!, undefined)
          yield* rb.until("cloud", "Ready")
          expect(yield* reload).toEqual({ _tag: "Reloaded" })
          yield* engine.trustSession({
            session,
            hash: (yield* engine.getSession({ session })).trust.hash,
          })
          yield* eventually(marked(rb), (now) => now)
          yield* Deferred.succeed(gates[1]!, undefined)
          yield* eventually(marked(rb), (now) => !now)
          expect((yield* rb.credential("cloud")).credential).toEqual({ _tag: "Detecting" })
        }),
        { providers: { cloud: provider } },
      )
    })

    it("lists it as done after a quit midway, as the next open checks it again", async () => {
      const on = await signedInAndOneRun()
      const providers = held(Deferred.makeUnsafe())
      const closing = Effect.flatMap(open, (rb) => Effect.andThen(marked(rb), rb.close))
      for (let quits = 0; quits < 2; quits++) {
        await start(on, closing, { providers })
        const listed = await start(
          on,
          Effect.flatMap(Engine, (engine) => engine.listSavedSessions({ details: true })),
        )
        expect(listed.sessions[0]?.progress).toMatchObject({ done: 2, next: "two" })
      }
      expect(await start(on, Effect.flatMap(open, marked), { providers })).toBe(true)
    })

    describe("with a second sign-in that reads the first one's outputs", () => {
      const SECOND = `<CloudLogin id="second" account="{{ .outputs.cloud.account }}" role="Admin" />`
      const RUNBOOK_OF_TWO = `${PINNED}\n\n${SECOND}\n\n<Run id="after" command="deploy" envFrom={["second"]} />`
      const account = {
        name: "account",
        value: Redacted.make("111"),
        sensitive: false,
        to: ["output"],
        file: false,
      } as const
      const env = Effect.succeed({ ...CLOUD_ENV, values: [...CLOUD_ENV.values, account] })
      const givingAccount = ({ cloud: made }: { readonly cloud: () => ScriptedProvider }) => ({
        cloud: (): ScriptedProvider => ({ ...made(), env }),
      })
      const both = async (upTo: "cloud" | "second" = "second") => {
        const on = machine(RUNBOOK_OF_TWO)
        let looks = 0
        const detect: ScriptedProvider["detect"] = (sources, constraints) =>
          upTo === "cloud" && looks++ > 0
            ? Effect.never
            : inEnvironment().detect!(sources, constraints)
        await start(
          on,
          Effect.gen(function* () {
            const rb = yield* open
            yield* rb.trust
            yield* rb.until(upTo, "Ready")
            yield* settle
          }),
          { providers: givingAccount({ cloud: () => ({ ...inEnvironment(), detect }) }) },
        )
        return on
      }
      const checkedOf = (rb: Effect.Success<typeof open>) =>
        Effect.map(rb.credential("second"), (view) => view.checkingSavedLogin === true)

      it("counts both as done while the first is checked, and goes next to what waits for the second", async () => {
        const on = await both()
        const gate = Deferred.makeUnsafe<void>()
        await start(
          on,
          Effect.gen(function* () {
            const rb = yield* open
            const { session } = rb.view
            expect((yield* rb.credential("cloud")).credential).toEqual({ _tag: "Detecting" })
            expect(yield* rb.status("second")).toMatchObject({ _tag: "Blocked" })
            expect(yield* checkedOf(rb)).toBe(true)
            const during = yield* countedIn(session)
            expect(during).toEqual({ done: 2, next: blockId("after") })
            expect(yield* listedNow).toMatchObject({ done: 2, next: "after" })
            yield* Deferred.succeed(gate, undefined)
            yield* rb.until("second", "Ready")
            expect(yield* checkedOf(rb)).toBe(false)
            expect(yield* countedIn(session)).toEqual(during)
          }),
          {
            providers: givingAccount(held(gate, { saved: cloud(({ kind }) => kind === "values") })),
          },
        )
      })

      it("counts neither once the first one's saved login is refused", async () => {
        const on = await both()
        const gate = Deferred.makeUnsafe<void>()
        await start(
          on,
          Effect.gen(function* () {
            const rb = yield* open
            expect(yield* checkedOf(rb)).toBe(true)
            yield* Deferred.succeed(gate, undefined)
            yield* eventually(marked(rb), (now) => !now)
            expect(yield* checkedOf(rb)).toBe(false)
            expect(yield* countedIn(rb.view.session)).toEqual({ done: 0, next: blockId("cloud") })
          }),
          { providers: givingAccount(held(gate, { saved: findsNothing })) },
        )
      })

      it("goes next to the second when only the first was signed in", async () => {
        const on = await both("cloud")
        await start(
          on,
          Effect.gen(function* () {
            const rb = yield* open
            expect(yield* checkedOf(rb)).toBe(false)
            expect(yield* countedIn(rb.view.session)).toEqual({ done: 1, next: blockId("second") })
          }),
          { providers: givingAccount(held(Deferred.makeUnsafe())) },
        )
      })
    })

    it("counts no sign-in that wasn't done when the session was saved", async () => {
      const on = machine(PINNED)
      const looks = { cloud: () => ({ ...inEnvironment(), detect: () => Effect.never }) }
      const markedOnce = Effect.gen(function* () {
        const rb = yield* open
        if (!rb.view.trust.trusted) yield* rb.trust
        expect((yield* rb.credential("cloud")).credential).toEqual({ _tag: "Detecting" })
        return yield* marked(rb)
      })
      expect(await start(on, markedOnce, { providers: looks })).toBe(false)
      expect(await start(on, markedOnce, { providers: looks })).toBe(false)
    })

    it("finishes no session whose every step counts as done", async () => {
      const on = await signedInAndOneRun(`${PINNED}\n\n<Run id="one" command="deploy" />`)
      const gate = Deferred.makeUnsafe<void>()
      const log = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          expect(yield* countedIn(rb.view.session)).toEqual({ done: 2, next: undefined })
          yield* Deferred.succeed(gate, undefined)
          yield* eventually(marked(rb), (now) => !now)
          expect(yield* countedIn(rb.view.session)).toEqual({ done: 1, next: blockId("cloud") })
          return yield* rb.close
        }),
        { providers: held(gate, { saved: findsNothing }) },
      )
      expect(log.filter(({ event }) => event._tag === "SessionFinished")).toEqual([])
    })
  })

  it("detects anew when the provider no longer finds the saved login, and forgets it once signed out", async () => {
    const on = machine(PINNED)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    const calls: ProviderCall[] = []
    await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "SignedOut")),
      { providers: { cloud: findsNothing }, calls },
    )
    expect(detectedIn(calls)).toEqual([["values"], ["env"]])
    expect(on.database.events().filter(({ kind }) => kind === "credential")).toEqual([])
  })

  it("brings a block closed while it checked a confirmed login back Found, having saved nothing of it", async () => {
    const on = machine('<CloudLogin id="cloud" />')
    const checking = (): ScriptedProvider => ({ ...inEnvironment(), env: Effect.never })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.until("cloud", "Found")
        yield* rb.act("cloud", { _tag: "Confirm" })
        yield* rb.until("cloud", "Confirming")
        yield* rb.close
      }),
      { providers: { cloud: checking } },
    )
    expect(on.database.events().filter(({ kind }) => kind === "credential")).toEqual([])
    const state = await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Found")),
      { providers: { cloud: inEnvironment } },
    )
    expect(state).toMatchObject({ _tag: "Found", identity: WHO, source: "env" })
  })

  it("keeps a saved login through a start whose provider cannot be reached", async () => {
    const on = machine(PINNED)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    await start(
      on,
      Effect.flatMap(open, (rb) => rb.until("cloud", "Unavailable")),
      { providers: {} },
    )
    const state = await start(on, signedIn, { providers: { cloud: inSavedValues } })
    expect(state._tag).toBe("Ready")
  })

  it("takes back a login signed in with a method only while the edited block still offers that method", async () => {
    const BLOCK = '<CloudLogin id="cloud" account="111" role="Admin" detect={false}'
    const offering = (finds: () => ScriptedProvider) => (): ScriptedProvider => ({
      ...finds(),
      info: {
        ...CLOUD_INFO,
        methods: [
          { name: "sso", label: "SSO", fields: [] },
          { name: "keys", label: "Keys", fields: [] },
        ],
      },
      signIn: () => Stream.make({ _tag: "SignedIn", identity: WHO } as const),
    })
    const outcomes: Array<unknown> = []
    for (const [methods, settles] of [
      ['["keys", "sso"]', "Ready"],
      ['["keys"]', "SignedOut"],
    ] as const) {
      const on = machine(`${BLOCK} />`)
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ source: "sso" })
        }),
        { providers: { cloud: offering(findsNothing) } },
      )
      on.files[RUNBOOK] = `${BLOCK} methods={${methods}} />`
      const calls: ProviderCall[] = []
      const state = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          return yield* rb.until("cloud", settles)
        }),
        { providers: { cloud: offering(inSavedValues) }, calls },
      )
      outcomes.push([state._tag, detectedIn(calls)])
    }
    expect(outcomes).toEqual([
      ["Ready", [["values"]]],
      ["SignedOut", []],
    ])
  })

  it("opens no provider for a resumed session that is not trusted", async () => {
    const on = machine(PINNED)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    on.files[RUNBOOK] = `${PINNED}\n\n<Note>Changed.</Note>`
    const calls: ProviderCall[] = []
    const view = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return yield* rb.credential("cloud")
      }),
      { providers: { cloud: inSavedValues }, calls },
    )
    expect(view.credential).toBeUndefined()
    expect(view.status).toEqual(UNTRUSTED)
    expect(calls).toEqual([])
  })
})

describe("saving a session", () => {
  const NOTE = ['<Form id="note">', "```yaml", "- name: text", "  type: string", "```", "</Form>"]
  const EVERY_PART = [FORM, NOTE.join("\n"), DEPLOY, '<Wrap id="done" />', PINNED].join("\n\n")

  type Opened = Effect.Success<typeof open>
  const plain = (row: EventRow) => Option.getOrThrow(testPlaintext(row.payload))
  const savedText = (database: MemorySessionDatabase, block: string, kind: string) => {
    const row = database.events().find((event) => event.block === block && event.kind === kind)
    return row === undefined ? "" : plain(row)
  }
  const onlyRow = (database: MemorySessionDatabase) => database.sessions()[0]!

  const review = (on: Machine, rb: Opened) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const session = rb.view.session
      const { folder } = yield* engine.getGeneratedFiles({ session })
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem
        yield* fs.mkdir(folder, { recursive: true })
        yield* fs.writeFile(`${folder}/main.tf`, "a\n")
      }).pipe(Effect.provide(on.fileSystem))
      yield* engine.getGeneratedFiles({ session })
      yield* engine.reviewGeneratedFiles({
        session,
        files: [{ path: "main.tf", hash: hashOf("a\n") }],
      })
    })

  const PARTS: ReadonlyArray<{
    readonly part: string
    readonly refuse: (database: MemorySessionDatabase) => Deferred.Deferred<void>
    readonly change: (
      rb: Opened,
      on: Machine,
    ) => Effect.Effect<unknown, unknown, Engine | RunbookReloads | Caller>
    readonly saved: (database: MemorySessionDatabase) => boolean
  }> = [
    {
      part: "the trust",
      refuse: (database) => database.refuseSession((row) => Option.isSome(row.trusted)),
      change: (rb) => rb.trust,
      saved: (database) => Option.isSome(onlyRow(database).trusted),
    },
    {
      part: "that a run finished the session",
      refuse: (database) => database.refuseSession((row) => Option.isSome(row.finishedAt)),
      change: (rb) => Effect.andThen(rb.trust, rb.run("done")),
      saved: (database) => Option.isSome(onlyRow(database).finishedAt),
    },
    {
      part: "the name",
      refuse: (database) => database.refuseSession((row) => row.name === "prod-deploy"),
      change: (rb) =>
        Effect.flatMap(Engine, (engine) =>
          engine.renameSession({ session: rb.view.session, name: "prod-deploy" }),
        ),
      saved: (database) => onlyRow(database).name === "prod-deploy",
    },
    {
      part: "the review",
      refuse: (database) => database.refuseEvent((row) => row.kind === "review"),
      change: (rb, on) => review(on, rb),
      saved: (database) => savedText(database, "", "review").includes("main.tf"),
    },
    {
      part: "a form's values",
      refuse: (database) =>
        database.refuseEvent((row) => row.block === "form" && row.kind === "values"),
      change: (rb) => rb.set("form", { region: "eu-west-1" }),
      saved: (database) => savedText(database, "form", "values").includes("eu-west-1"),
    },
    {
      part: "a form's submit",
      refuse: (database) =>
        database.refuseEvent((row) => row.block === "form" && row.kind === "run"),
      change: (rb) => Effect.andThen(rb.trust, rb.run("form")),
      saved: (database) => savedText(database, "form", "run") !== "",
    },
    {
      part: "a task's run",
      refuse: (database) =>
        database.refuseEvent(
          (row) => row.block === "deploy" && row.kind === "run" && plain(row).includes('"Done"'),
        ),
      change: (rb) => Effect.andThen(rb.trust, rb.run("deploy")),
      saved: (database) => savedText(database, "deploy", "run").includes('"Done"'),
    },
    {
      part: "a login and the values it gave",
      refuse: (database) =>
        database.refuseEvent((row) => row.block === "cloud" && row.kind === "credential"),
      change: (rb) => Effect.andThen(rb.trust, rb.until("cloud", "Ready")),
      saved: (database) => savedText(database, "cloud", "credential") !== "",
    },
  ]

  for (const { part, refuse, change, saved } of PARTS)
    it(`saves ${part} on the session's next update when the database refused it once`, async () => {
      const on = machine(EVERY_PART)
      const held = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          const refused = refuse(on.database)
          yield* change(rb, on)
          yield* Deferred.await(refused)
          yield* rb.set("note", { text: "nudge" })
          return saved(on.database)
        }),
        { providers: { cloud: inEnvironment } },
      )
      expect(held).toBe(true)
    })

  const formValuesPuts = (database: MemorySessionDatabase) => {
    const puts: Array<ReadonlyArray<string | undefined>> = []
    database.refuseEvent((row) => {
      if (row.block === "form" && row.kind === "values") {
        const {
          values,
          submitted,
        }: { values: { region: string }; submitted?: { values: { region: string } } } = JSON.parse(
          plain(row),
        )
        puts.push([values.region, submitted?.values.region])
      }
      return false
    })
    return puts
  }

  it("saves the submitted values only while they differ from the form's", async () => {
    const on = machine(FORM)
    const puts = formValuesPuts(on.database)
    const written = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* settle
        const after = (act: Effect.Effect<unknown, unknown, Engine | Caller>) =>
          Effect.gen(function* () {
            const before = puts.length
            yield* act
            yield* settle
            return puts.slice(before)
          })
        return [
          yield* after(rb.run("form")),
          yield* after(rb.set("form", { region: "us-east-2" })),
          yield* after(rb.set("form", { region: "eu-west-1" })),
          yield* after(rb.set("form", { region: "ap-south-1" })),
          yield* after(rb.run("form")),
        ]
      }),
    )
    expect(written).toEqual([
      [],
      [["us-east-2", "eu-west-1"]],
      [["eu-west-1", undefined]],
      [["ap-south-1", "eu-west-1"]],
      [["ap-south-1", undefined]],
    ])
  })

  it("saves an edited form of over half the limit without the submitted values, and no warning", async () => {
    const on = machine(FORM)
    const long = (letter: string) => letter.repeat(MAX_SAVED_PAYLOAD_CHARS * 0.6)
    const { warnings } = await start(
      on,
      warned(
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.set("form", { region: long("a") })
          yield* rb.run("form")
          yield* rb.set("form", { region: long("b") })
          yield* settle
        }),
      ),
    )
    const payload: { values: { region: string } } = JSON.parse(
      savedText(on.database, "form", "values"),
    )
    expect(payload.values.region === long("b")).toBe(true)
    expect(payload).not.toHaveProperty("submitted")
    expect(warnings).toEqual([])
  })

  it("ignores the submitted values once the runbook changed, a field removed", async () => {
    const on = machine(FORM)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        yield* rb.set("form", { region: "us-east-2" })
      }),
    )
    expect(savedText(on.database, "form", "values")).toContain('"submitted"')
    on.files[RUNBOOK] = FORM.replace("- name: token\n  type: string\n  sensitive: true\n", "")
    const reopened = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        return yield* rb.form("form")
      }),
    )
    expect(valuesOf(reopened.fields)).toEqual({ region: { _tag: "Shown", value: "us-east-2" } })
    expect(reopened.status).not.toEqual({ _tag: "Done", outcome: "success" })
  })

  it("holds an edited secret's submitted value in no clear row", async () => {
    const on = machine(FORM)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1", token: "sent-SECRET" })
        yield* rb.run("form")
        yield* rb.set("form", { token: "typed-SECRET" })
      }),
    )
    expect(JSON.parse(savedText(on.database, "form", "values"))).toMatchObject({
      values: { token: "typed-SECRET" },
      submitted: { values: { token: "sent-SECRET" } },
    })
    expect(inClear(on.database, "sent-SECRET")).toBe(false)
    expect(inClear(on.database, "typed-SECRET")).toBe(false)
  })

  it("tries a row the database refuses for good once a save, and saves nothing that needs it meanwhile", async () => {
    const on = machine(EVERY_PART)
    on.database.failing.add("putSession")
    const tried = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const calls = () => ({
          putSession: on.database.calls("putSession"),
          putEvent: on.database.calls("putEvent"),
        })
        const before = calls()
        for (const text of ["a", "b", "c"]) yield* rb.set("note", { text })
        const after = calls()
        return {
          putSession: after.putSession - before.putSession,
          putEvent: after.putEvent - before.putEvent,
        }
      }),
    )
    expect(tried).toEqual({ putSession: 3, putEvent: 0 })
  })

  it("says it is not saved while the database refuses its row, which every other part needs", async () => {
    const on = machine(EVERY_PART)
    on.database.failing.add("putSession")
    const notSaved = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const engine = yield* Engine
        return (yield* engine.getSession({ session: rb.view.session })).notSaved
      }),
    )
    expect(notSaved).toEqual({
      message: expect.stringContaining("could not putSession: disk error"),
    })
  })

  it("keeps saying it is not saved while a part still fails, though a part after it in the same save goes in", async () => {
    const on = machine(EVERY_PART)
    const found = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const engine = yield* Engine
        on.database.failing.add("putSession")
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        return {
          notSaved: (yield* engine.getSession({ session: rb.view.session })).notSaved,
          values: savedText(on.database, "form", "values").includes("eu-west-1"),
        }
      }),
    )
    expect(found).toEqual({
      notSaved: { message: expect.stringContaining("could not putSession: disk error") },
      values: true,
    })
  })

  it("says so again when why it is not saved changes, and once a save succeeds", async () => {
    const on = machine(EVERY_PART)
    const changes = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const values = (row: EventRow) => row.block === "form" && row.kind === "values"
        on.database.refuseEvent(values, "database is locked")
        yield* rb.set("form", { region: "eu-west-1" })
        on.database.refuseEvent(values, "disk full")
        yield* rb.set("note", { text: "a" })
        yield* rb.set("note", { text: "b" })
        const events = yield* rb.close
        return events.flatMap(({ event }) =>
          event._tag === "NotSavedChanged" ? [event.notSaved?.message] : [],
        )
      }),
    )
    expect(changes).toEqual([
      expect.stringContaining("could not putEvent: database is locked"),
      expect.stringContaining("could not putEvent: disk full"),
      undefined,
    ])
  })

  it("warns once of a row the database refuses for good, not on every save", async () => {
    const on = machine(EVERY_PART)
    on.database.failing.add("putSession")
    const { warnings } = await start(
      on,
      warned(
        Effect.gen(function* () {
          const rb = yield* open
          for (const text of ["a", "b", "c"]) yield* rb.set("note", { text })
        }),
      ),
    )
    expect(warnings).toEqual(["The session store could not putSession: disk error"])
  })

  const ELSEWHERE = decodeId("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")
  const elsewhere = <A, E>(on: Machine, effect: Effect.Effect<A, E, SessionStore>) =>
    Effect.provide(effect, testSessionStore({ database: on.database }))

  const renameTaken = (on: Machine, rb: Opened, name: string) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const renamed = makeHold()
      on.database.holding.set("putSession", renamed)
      const renaming = yield* Effect.forkChild(
        engine.renameSession({ session: rb.view.session, name }),
      )
      yield* Deferred.await(renamed.reached)
      on.database.holding.delete("putSession")
      yield* elsewhere(
        on,
        Effect.flatMap(SessionStore, (store) =>
          store.keep({
            id: ELSEWHERE,
            name: sessionName(name),
            runbook: "/rb/other.mdx",
            runbookHash: rb.view.trust.hash,
            createdAt: 0,
            firstSequence: 0,
            opener: "person",
          }),
        ),
      )
      yield* Deferred.succeed(renamed.release, undefined)
      yield* Fiber.join(renaming)
    })

  it("keeps saving a name another Runbooks took, warning once, until it is free", async () => {
    const on = machine(EVERY_PART)
    const { result, warnings } = await start(
      on,
      warned(
        Effect.gen(function* () {
          const rb = yield* open
          yield* renameTaken(on, rb, "prod-deploy")
          for (const text of ["a", "b", "c"]) yield* rb.set("note", { text })
          const held = on.database.sessions().find(({ id }) => id === rb.view.session)?.name
          yield* elsewhere(
            on,
            Effect.flatMap(SessionStore, (store) => store.forget(ELSEWHERE)),
          )
          yield* rb.set("note", { text: "d" })
          return {
            held,
            freed: on.database.sessions().find(({ id }) => id === rb.view.session)?.name,
          }
        }),
      ),
    )
    expect(result).toEqual({ held: expect.not.stringMatching("prod-deploy"), freed: "prod-deploy" })
    expect(warnings).toEqual([
      `The session store could not putSession: Session ${ELSEWHERE} is called prod-deploy.`,
    ])
  })

  it("says nothing of a name another Runbooks took: every other part is still saved", async () => {
    const on = machine(EVERY_PART)
    const found = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const engine = yield* Engine
        yield* renameTaken(on, rb, "prod-deploy")
        yield* rb.set("form", { region: "eu-west-1" })
        const notSaved = (yield* engine.getSession({ session: rb.view.session })).notSaved
        const events = yield* rb.close
        return {
          notSaved,
          values: savedText(on.database, "form", "values").includes("eu-west-1"),
          changes: events.filter(({ event }) => event._tag === "NotSavedChanged"),
        }
      }),
    )
    expect(found).toEqual({ notSaved: undefined, values: true, changes: [] })
  })
})

const putSession = (on: Machine, row: SessionRow) =>
  Effect.runPromise(
    Effect.flatMap(SessionDatabase, (db) => db.putSession(row)).pipe(
      Effect.provide(on.database.layer),
    ),
  )

const leftAlone = async (on: Machine) => {
  const id = await start(
    on,
    Effect.gen(function* () {
      const rb = yield* open
      yield* rb.set("form", { region: "eu-west-1" })
      return rb.view.session
    }),
  )
  on.files[`/work/${id}/repo/main.tf`] = "terraform {}"
  on.files[`/state/${id}/cloud/token`] = "tok-SECRET"
  const [row] = on.database.sessions()
  if (row === undefined) throw new Error("The session was not saved.")
  return row
}

const STALE = Date.now() - MAX_SESSION_AGE_MILLIS - 60_000

const trashOn = (on: Machine, refusing = false) => {
  const moved: string[] = []
  const layer = Layer.succeed(Trash, {
    move: (folder) =>
      refusing
        ? Effect.fail(new TrashError({ path: folder, cause: new Error("The trash is full.") }))
        : Effect.sync(() => {
            moved.push(folder)
            for (const file of Object.keys(on.files))
              if (file.startsWith(`${folder}/`)) {
                on.files[`/trash/${file.slice("/work/".length)}`] = on.files[file]!
                delete on.files[file]
              }
          }),
  })
  return { layer, moved }
}

describe("retention", () => {
  it("moves an expired session's folder to the trash where there is one, and deletes its state", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const row = await leftAlone(on)
    await putSession(on, { ...row, usedAt: STALE })
    const trash = trashOn(on)
    await start(on, Effect.void, { trash: trash.layer })
    expect(trash.moved).toEqual([`/work/${row.id}`])
    expect(on.files[`/trash/${row.id}/repo/main.tf`]).toBe("terraform {}")
    expect(Object.keys(on.files).filter((file) => file.startsWith(`/state/${row.id}`))).toEqual([])
    expect(on.database.sessions()).toEqual([])
  })

  it("keeps an expired session whose folder the trash refuses, for the next start to try again", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const row = await leftAlone(on)
    await putSession(on, { ...row, usedAt: STALE })
    await start(on, Effect.void, { trash: trashOn(on, true).layer })
    expect(on.database.sessions().map(({ id }) => id)).toEqual([row.id])
    expect(on.files[`/work/${row.id}/repo/main.tf`]).toBe("terraform {}")
  })

  it(`drops a session unused for ${MAX_SESSION_AGE_MILLIS / 86_400_000} days, with its folders, when the app starts`, async () => {
    const on = machine(FORM_AND_DEPLOY)
    const row = await leftAlone(on)
    await putSession(on, { ...row, usedAt: STALE })

    const view = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(Object.keys(on.files).filter((file) => file.includes(row.id))).toEqual([])
    expect(String(view.session)).not.toBe(row.id)
    expect(view.resumed).toBeUndefined()
    expect(on.database.sessions().map(({ id }) => id)).toEqual([view.session])
  })

  it("keeps a session used since, and its folders", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const row = await leftAlone(on)
    const view = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(String(view.session)).toBe(row.id)
    expect(on.files[`/work/${row.id}/repo/main.tf`]).toBe("terraform {}")
  })

  it("keeps a session whose folders cannot be deleted, for the next start to try again", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const row = await leftAlone(on)
    await putSession(on, { ...row, usedAt: STALE })
    const stuck: Machine = {
      ...on,
      fileSystem: Layer.succeed(FileSystem, {
        ...testFileSystem(on.files, ["/rb"]),
        rm: (folder) =>
          Effect.fail(new FileWriteError({ path: folder, cause: new Error("Device busy") })),
      }),
    }
    await start(stuck, Effect.void)
    expect(on.database.sessions().map(({ id }) => id)).toEqual([row.id])
    await start(on, Effect.void)
    expect(on.database.sessions()).toEqual([])
  })

  const keepingState = (on: Machine): Machine => {
    const files = testFileSystem(on.files, ["/rb"])
    return {
      ...on,
      fileSystem: Layer.succeed(FileSystem, {
        ...files,
        rm: (folder, options) =>
          folder.startsWith("/state/")
            ? Effect.fail(new FileWriteError({ path: folder, cause: new Error("Device busy") }))
            : files.rm(folder, options),
      }),
    }
  }

  const deleting = (on: Machine, id: string, trash: Layer.Layer<Trash>) =>
    start(
      on,
      Effect.flatMap(Engine, (engine) => engine.deleteSavedSession({ session: decodeId(id) })),
      { trash },
    )

  it("answers FolderKept when the state folder can't be deleted, and deletes it when asked again", async () => {
    const on = machine(FORM)
    const row = await leftAlone(on)
    const trash = trashOn(on)
    expect(await deleting(keepingState(on), row.id, trash.layer)).toEqual({
      _tag: "FolderKept",
      path: `/state/${row.id}`,
      message: "Device busy",
    })
    expect(on.database.sessions().map(({ id }) => id)).toEqual([row.id])
    expect(on.files[`/trash/${row.id}/repo/main.tf`]).toBe("terraform {}")
    expect(await deleting(on, row.id, trash.layer)).toEqual({ _tag: "Deleted" })
    expect(on.database.sessions()).toEqual([])
    expect(on.files[`/state/${row.id}/cloud/token`]).toBeUndefined()
  })

  it("answers RowKept when the database can't delete the row, and deletes it when asked again", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const id = await start(on, fillAndDeploy)
    const trash = trashOn(on)
    on.database.failing.add("deleteSession")
    expect(await deleting(on, id, trash.layer)).toEqual({ _tag: "RowKept" })
    expect(on.database.sessions().map((row) => row.id)).toEqual([id])
    on.database.failing.clear()
    const broughtBack = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return [rb.view.session, (yield* rb.task("deploy")).status?._tag]
      }),
    )
    expect(broughtBack).toEqual([id, "Done"])
    expect(await deleting(on, id, trash.layer)).toEqual({ _tag: "Deleted" })
    expect(on.database.sessions()).toEqual([])
  })

  it("logs what is left of an expired session at each step that fails, and tries at the next start", async () => {
    const on = machine(FORM_AND_DEPLOY)
    const row = await leftAlone(on)
    await putSession(on, { ...row, usedAt: STALE })
    const warnings: string[] = []
    const heard = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      }),
    ])
    const startHeard = (from: Machine, refusing = false) =>
      start({ ...from, fileSystem: Layer.merge(from.fileSystem, heard) }, Effect.void, {
        trash: trashOn(on, refusing).layer,
      })

    await startHeard(on, true)
    await startHeard(keepingState(on))
    on.database.failing.add("deleteSession")
    await startHeard(on)
    expect(warnings).toEqual([
      `Session ${row.id} was kept: its folder /work/${row.id} could not be moved to the trash: The trash is full.`,
      `Session ${row.id} is still saved: its folder /state/${row.id} could not be deleted: Device busy`,
      `Session ${row.id} is still saved, though its folders are gone. The session store could not deleteSession: disk error`,
    ])
    on.database.failing.clear()
    await startHeard(on)
    expect(on.database.sessions()).toEqual([])
  })

  it("deletes no folder for a row whose id the engine did not make", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await putSession(on, {
      id: "../rb",
      name: "rb",
      runbook: RUNBOOK,
      createdAt: 0,
      usedAt: STALE,
      trusted: Option.none(),
      nextSequence: 0,
      finishedAt: Option.none(),
      launchedFrom: Option.none(),
    })
    await start(on, Effect.void)
    expect(on.files[RUNBOOK]).toBe(FORM_AND_DEPLOY)
    expect(on.database.sessions()).toEqual([])
  })
})

describe("a resumed run its block checks (TaskBlock.checkResumed)", () => {
  const machineWithDisk = (runbook: string, more: Readonly<Record<string, string>> = {}) => {
    const files = { [RUNBOOK]: runbook, ...more }
    const disk = testFileSystem(files, ["/rb"])
    const on: Machine = {
      files,
      database: memorySessionDatabase(),
      fileSystem: Layer.succeed(FileSystem, disk),
    }
    return { on, disk }
  }

  // Each check runs in turn, so once the last has started its block over, the others have answered.
  const RUNBOOK_CHECKED = [
    '<Checked id="broken" url="https://example.com/acme/broken.git" />',
    '<Checked id="kept" url="https://example.com/acme/kept.git" />',
    '<Checked id="lost" url="https://example.com/acme/lost.git" />',
    '<Run id="after" command="deploy" dependsOn="lost" />',
  ].join("\n\n")

  const runAll = (blocks: ReadonlyArray<string> = ["broken", "kept", "lost"]) =>
    Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      const made: Record<string, string> = {}
      for (const block of blocks) {
        yield* rb.run(block)
        const path = (yield* rb.task(block)).outputs.path
        if (path?._tag !== "Shown") throw new Error(`${block} gave no path`)
        made[block] = path.value
      }
      return made
    })

  const eventAbout = (
    session: SessionId,
    tag: "OutputsWithdrawn" | "NoticesChanged",
    block: string,
  ) =>
    Effect.flatMap(Engine, (engine) =>
      engine.events({ session }).pipe(
        Stream.filter(({ event }) => event._tag === tag && event.block === blockId(block)),
        Stream.runHead,
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () => Effect.die(new Error(`no ${tag} about ${block}`)),
        }),
      ),
    )

  const withdrawn = (session: SessionId, block: string) =>
    eventAbout(session, "OutputsWithdrawn", block)

  it("starts over a done run whose check finds what it left gone, and says what until the block runs again; keeps one still there, and one whose check broke", async () => {
    const { on, disk } = machineWithDisk(RUNBOOK_CHECKED)
    const made = await start(on, runAll())
    await Effect.runPromise(
      Effect.all([
        disk.rm(made.broken ?? "", { recursive: true }),
        disk.rm(made.lost ?? "", { recursive: true }),
      ]),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* withdrawn(rb.view.session, "lost")
        yield* eventAbout(rb.view.session, "NoticesChanged", "lost")
        const views = {
          broken: yield* rb.task("broken"),
          kept: yield* rb.task("kept"),
          lost: yield* rb.task("lost"),
          after: yield* rb.task("after"),
        }
        const repositories = yield* (yield* Engine).getRepositories({ session: rb.view.session })
        yield* rb.run("lost")
        return { views, repositories, ran: yield* rb.task("lost") }
      }),
    )
    const { views } = resumed
    expect(views.lost.status).toEqual({ _tag: "Idle" })
    expect(views.lost.actions).toEqual(["run"])
    expect(views.lost.outputs).toEqual({})
    expect(views.lost.notices).toEqual([
      {
        heading: "This block's repository is gone",
        message: `Nothing is at ${made.lost}.`,
      },
    ])
    expect(views.after.status).toMatchObject({ _tag: "Blocked" })
    expect(resumed.repositories.map(({ block }) => block)).toEqual([
      blockId("broken"),
      blockId("kept"),
    ])
    for (const view of [views.broken, views.kept]) {
      expect(view.status).toEqual({ _tag: "Done", outcome: "success" })
      expect(view.notices).toBeUndefined()
    }
    expect(resumed.ran.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(resumed.ran.notices).toBeUndefined()
  })

  it("asks a done run's check with the environment a new run gets, less the variables of the runbook's sign-in blocks", async () => {
    const processEnvironment = {
      PATH: "/usr/bin:/bin",
      KEPT: "kept",
      GITHUB_TOKEN: "ghp_ambient",
      GITLAB_TOKEN: "glpat_ambient",
    }
    const SET_FOR_A_RUN = /^(RUNBOOK_|GENERATED_FILES$|REPO_FILES$)/
    const given = (env: RunEnv) =>
      Object.fromEntries(
        Object.entries(env)
          .filter(([name]) => !SET_FOR_A_RUN.test(name))
          .map(([name, value]) => [name, Redacted.value(value)]),
      )
    const ran: Array<Record<string, string>> = []
    const asked: Array<Record<string, string>> = []
    const registry = {
      ...REGISTRY,
      Checked: defineTask({
        ...checked,
        effects: ["process"],
        run: (p, input) => {
          ran.push(given(input.env))
          return checked.run(p, input)
        },
        checkResumed: (_p, { env }) =>
          Effect.sync(() => {
            asked.push(given(env))
            return Option.none()
          }),
      }),
    }
    const plain = { KEPT: "kept", PATH: "/usr/bin:/bin" }
    for (const [signIn, expected] of [
      ['<GitLogin id="git" />', plain],
      ["", { ...plain, GITHUB_TOKEN: "ghp_ambient", GITLAB_TOKEN: "glpat_ambient" }],
    ] as const) {
      ran.length = 0
      asked.length = 0
      const on = machine(
        `${signIn}\n\n<Checked id="repo" url="https://example.com/acme/infra.git" />`,
      )
      await start(on, runAll(["repo"]), { registry, processEnvironment })
      await start(
        on,
        Effect.andThen(
          open,
          eventually(
            Effect.sync(() => asked.length),
            (count) => count > 0,
          ),
        ),
        { registry, processEnvironment },
      )
      expect({ ran, asked }).toEqual({ ran: [expected], asked: [expected] })
    }
  })

  it("keeps a done run whose check finds what it left changed, its outputs and repository, and says what until the block runs again", async () => {
    const { on } = machineWithDisk(
      [
        '<Checked id="moved" url="https://example.com/acme/moved.git" />',
        '<Run id="after" command="deploy" dependsOn="moved" />',
      ].join("\n\n"),
    )
    const made = await start(on, runAll(["moved"]))
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* eventAbout(rb.view.session, "NoticesChanged", "moved")
        const before = { moved: yield* rb.task("moved"), after: yield* rb.task("after") }
        const repositories = yield* (yield* Engine).getRepositories({ session: rb.view.session })
        yield* rb.run("moved")
        return { before, repositories, ran: yield* rb.task("moved") }
      }),
    )
    const { moved, after } = resumed.before
    expect(moved.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(moved.outputs.path).toMatchObject({ _tag: "Shown", value: made.moved })
    expect(moved.notices).toEqual([
      { heading: "This repository is on fix, not main", message: `At ${made.moved}.` },
    ])
    expect(after.status).not.toMatchObject({ _tag: "Blocked" })
    expect(resumed.repositories.map(({ block }) => block)).toEqual([blockId("moved")])
    expect(resumed.ran.notices).toBeUndefined()
  })

  it("keeps a done run whose check throws as it is asked, before it makes an effect, as one whose check dies", async () => {
    const { on, disk } = machineWithDisk(
      [
        '<Checked id="thrown" url="https://example.com/acme/thrown.git" />',
        '<Checked id="lost" url="https://example.com/acme/lost.git" />',
      ].join("\n\n"),
    )
    const made = await start(on, runAll(["thrown", "lost"]))
    await Effect.runPromise(
      Effect.all([
        disk.rm(made.thrown ?? "", { recursive: true }),
        disk.rm(made.lost ?? "", { recursive: true }),
      ]),
    )
    const views = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* withdrawn(rb.view.session, "lost")
        return { thrown: yield* rb.task("thrown"), lost: yield* rb.task("lost") }
      }),
    )
    expect(views.thrown.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(views.thrown.notices).toBeUndefined()
    expect(views.lost.status).toEqual({ _tag: "Idle" })
  })

  it("says what is gone until the block is reset, and saves it as started over with nothing said of it: the next resume has it not done, and checks nothing of it", async () => {
    const { on, disk } = machineWithDisk(RUNBOOK_CHECKED)
    const made = await start(on, runAll())
    await Effect.runPromise(disk.rm(made.lost ?? "", { recursive: true }))
    const [before, after] = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* withdrawn(rb.view.session, "lost")
        const said = yield* rb.task("lost")
        yield* rb.reset("lost")
        return [said, yield* rb.task("lost")] as const
      }),
    )
    expect(before.notices).toBeDefined()
    expect(after.notices).toBeUndefined()
    const lost = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return yield* rb.task("lost")
      }),
    )
    expect(lost.status).toEqual({ _tag: "Idle" })
    expect(lost.notices).toBeUndefined()
  })

  it("says what is gone of a block a reload keeps, at its new place, and nothing of a block of that id the reload changed, replaced, or dropped and brought back", async () => {
    const checkedOf = (id: string, repo = id) =>
      `<Checked id="${id}" url="https://example.com/acme/${repo}.git" />`
    const { on, disk } = machineWithDisk(
      ["kept", "changed", "replaced", "dropped"].map((id) => checkedOf(id)).join("\n\n"),
    )
    const made = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        const paths: string[] = []
        for (const block of ["kept", "changed", "replaced", "dropped"]) {
          yield* rb.run(block)
          const path = (yield* rb.task(block)).outputs.path
          if (path?._tag !== "Shown") throw new Error(`${block} gave no path`)
          paths.push(path.value)
        }
        return paths
      }),
    )
    await Effect.runPromise(Effect.forEach(made, (path) => disk.rm(path, { recursive: true })))
    const seen = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const { session } = rb.view
        for (const block of ["kept", "changed", "replaced", "dropped"])
          yield* withdrawn(session, block)
        const said = yield* rb.task("kept")
        yield* disk.writeFile(
          RUNBOOK,
          [
            '<Run id="first" command="deploy" />',
            checkedOf("kept"),
            checkedOf("changed", "elsewhere"),
            '<Run id="replaced" command="deploy" />',
          ].join("\n\n"),
        )
        const reloaded = yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        const after = {
          kept: yield* rb.task("kept"),
          changed: yield* rb.task("changed"),
          replaced: yield* rb.task("replaced"),
        }
        yield* disk.writeFile(
          RUNBOOK,
          ["kept", "changed", "replaced", "dropped"].map((id) => checkedOf(id)).join("\n\n"),
        )
        const back = yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        return { said, reloaded, after, back, dropped: yield* rb.task("dropped") }
      }),
    )
    expect([seen.reloaded, seen.back]).toEqual([{ _tag: "Reloaded" }, { _tag: "Reloaded" }])
    expect(seen.said.notices).toBeDefined()
    expect(seen.after.kept.notices).toEqual(seen.said.notices)
    expect(seen.after.replaced.tag).toBe("Run")
    expect(seen.after.replaced.notices).toBeUndefined()
    expect(seen.after.changed.notices).toBeUndefined()
    expect(seen.dropped.notices).toBeUndefined()
  })

  const askedSoFar = Effect.andThen(
    settle,
    Effect.sync(() => [...checksAsked]),
  )

  const askedAtLeast = (count: number) =>
    eventually(
      Effect.sync(() => [...checksAsked]),
      (asked) => asked.length >= count,
    )

  it("checks nothing of a session that comes back untrusted until the person trusts it, then each run once", async () => {
    const { on, disk } = machineWithDisk(
      [
        '<Checked id="kept" url="https://example.com/acme/kept.git" />',
        '<Checked id="lost" url="https://example.com/acme/lost.git" />',
        '<Run id="deploy" command="deploy" path="deploy.sh" />',
      ].join("\n\n"),
      { "/rb/deploy.sh": "echo 1" },
    )
    const made = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("kept")
        yield* rb.run("lost")
        const path = (yield* rb.task("lost")).outputs.path
        return path?._tag === "Shown" ? path.value : ""
      }),
    )
    await Effect.runPromise(disk.rm(made, { recursive: true }))
    on.files["/rb/deploy.sh"] = "echo 2"
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        const untrusted = {
          trusted: rb.view.trust.trusted,
          asked: yield* askedSoFar,
          lost: yield* rb.task("lost"),
        }
        yield* rb.trust
        yield* withdrawn(rb.view.session, "lost")
        return { untrusted, asked: yield* askedAtLeast(2), lost: yield* rb.task("lost") }
      }),
    )
    expect(resumed.untrusted.trusted).toBe(false)
    expect(resumed.untrusted.asked).toEqual([])
    expect(resumed.untrusted.lost.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(resumed.untrusted.lost.notices).toBeUndefined()
    expect([...resumed.asked].sort()).toEqual([
      "https://example.com/acme/kept.git",
      "https://example.com/acme/lost.git",
    ])
    expect(resumed.lost.status).toEqual({ _tag: "Idle" })
    expect(resumed.lost.notices).toBeDefined()
  })

  it("checks nothing of a session resumed while instruction mode is on, then each run by itself once the mode turns off", async () => {
    const { on, disk } = machineWithDisk(
      [
        '<Checked id="kept" url="https://example.com/acme/kept.git" />',
        '<Checked id="lost" url="https://example.com/acme/lost.git" />',
      ].join("\n\n"),
    )
    const made = await start(on, runAll(["kept", "lost"]))
    await Effect.runPromise(disk.rm(made.lost ?? "", { recursive: true }))
    checksAsked.length = 0
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* Effect.sleep("300 millis")
        const whileOn = {
          trusted: rb.view.trust.trusted,
          asked: yield* askedSoFar,
          lost: yield* rb.task("lost"),
        }
        yield* (yield* SettingsStore).change({ instructionMode: false })
        yield* withdrawn(rb.view.session, "lost")
        return { whileOn, asked: yield* askedAtLeast(2), lost: yield* rb.task("lost") }
      }),
      { settings: { instructionMode: true } },
    )
    expect(resumed.whileOn.trusted).toBe(true)
    expect(resumed.whileOn.asked).toEqual([])
    expect(resumed.whileOn.lost.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(resumed.whileOn.lost.notices).toBeUndefined()
    expect([...resumed.asked].sort()).toEqual([
      "https://example.com/acme/kept.git",
      "https://example.com/acme/lost.git",
    ])
    expect(resumed.lost.status).toEqual({ _tag: "Idle" })
    expect(resumed.lost.notices).toBeDefined()
  })

  it("checks each run once: trusting the session again checks nothing more", async () => {
    const { on, disk } = machineWithDisk(
      [
        '<Checked id="kept" url="https://example.com/acme/kept.git" />',
        '<Checked id="lost" url="https://example.com/acme/lost.git" />',
      ].join("\n\n"),
    )
    const made = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("kept")
        yield* rb.run("lost")
        const path = (yield* rb.task("lost")).outputs.path
        return path?._tag === "Shown" ? path.value : ""
      }),
    )
    await Effect.runPromise(disk.rm(made, { recursive: true }))
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* withdrawn(rb.view.session, "lost")
        const first = yield* askedAtLeast(2)
        yield* rb.trust
        yield* rb.trust
        return { trusted: rb.view.trust.trusted, first, again: yield* askedSoFar }
      }),
    )
    expect(resumed.trusted).toBe(true)
    expect([...resumed.first].sort()).toEqual([
      "https://example.com/acme/kept.git",
      "https://example.com/acme/lost.git",
    ])
    expect(resumed.again).toEqual(resumed.first)
  })

  it("checks the run of a block a reload kept and moved before the person trusted the session, and says what is gone at its new place", async () => {
    const lost = '<Checked id="lost" url="https://example.com/acme/lost.git" />'
    const deploy = '<Run id="deploy" command="deploy" path="deploy.sh" />'
    const { on, disk } = machineWithDisk([lost, deploy].join("\n\n"), {
      "/rb/deploy.sh": "echo 1",
    })
    const made = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("lost")
        const path = (yield* rb.task("lost")).outputs.path
        return path?._tag === "Shown" ? path.value : ""
      }),
    )
    await Effect.runPromise(disk.rm(made, { recursive: true }))
    on.files["/rb/deploy.sh"] = "echo 2"
    const seen = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* disk.writeFile(
          RUNBOOK,
          ['<Run id="first" command="deploy" />', lost, deploy].join("\n\n"),
        )
        const reloaded = yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        const kept = yield* rb.task("lost")
        const { trust } = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: trust.hash })
        const asked = yield* askedAtLeast(1)
        yield* settle
        return { reloaded, kept, asked, lost: yield* rb.task("lost") }
      }),
    )
    expect(seen.reloaded).toEqual({ _tag: "Reloaded" })
    expect(seen.kept.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(seen.asked).toEqual(["https://example.com/acme/lost.git"])
    expect(seen.lost.status).toEqual({ _tag: "Idle" })
    expect(seen.lost.notices).toEqual([
      {
        heading: "This block's repository is gone",
        message: `Nothing is at ${made}.`,
      },
    ])
  })

  it("checks no run of a block a reload started over or dropped before the person trusted the session", async () => {
    const checkedOf = (id: string, repo = id) =>
      `<Checked id="${id}" url="https://example.com/acme/${repo}.git" />`
    const deploy = '<Run id="deploy" command="deploy" path="deploy.sh" />'
    const { on, disk } = machineWithDisk(
      [checkedOf("changed"), checkedOf("dropped"), deploy].join("\n\n"),
      { "/rb/deploy.sh": "echo 1" },
    )
    const made = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        const paths: string[] = []
        for (const block of ["changed", "dropped"]) {
          yield* rb.run(block)
          const path = (yield* rb.task(block)).outputs.path
          if (path?._tag !== "Shown") throw new Error(`${block} gave no path`)
          paths.push(path.value)
        }
        return paths
      }),
    )
    await Effect.runPromise(Effect.forEach(made, (path) => disk.rm(path, { recursive: true })))
    on.files["/rb/deploy.sh"] = "echo 2"
    const seen = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* disk.writeFile(RUNBOOK, [checkedOf("changed", "elsewhere"), deploy].join("\n\n"))
        const reloaded = yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        const { trust } = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: trust.hash })
        return { reloaded, asked: yield* askedSoFar, changed: yield* rb.task("changed") }
      }),
    )
    expect(seen.reloaded).toEqual({ _tag: "Reloaded" })
    expect(seen.asked).toEqual([])
    expect(seen.changed.status).toEqual({ _tag: "Idle" })
    expect(seen.changed.notices).toBeUndefined()
  })

  it("checks a run once though a reload before trust adds a second block of its id", async () => {
    const kept = '<Checked id="kept" url="https://example.com/acme/kept.git" />'
    const deploy = '<Run id="deploy" command="deploy" path="deploy.sh" />'
    const { on, disk } = machineWithDisk([kept, deploy].join("\n\n"), {
      "/rb/deploy.sh": "echo 1",
    })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("kept")
      }),
    )
    on.files["/rb/deploy.sh"] = "echo 2"
    const asked = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* disk.writeFile(RUNBOOK, [kept, kept, deploy].join("\n\n"))
        expect(yield* (yield* RunbookReloads).reload(session, "read", "watcher")).toEqual({
          _tag: "Reloaded",
        })
        const { trust } = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: trust.hash })
        yield* askedAtLeast(1)
        return yield* askedSoFar
      }),
    )
    expect(asked).toEqual(["https://example.com/acme/kept.git"])
  })

  it("starts the checks in the places a reload before trust gives the blocks", async () => {
    const first = '<Checked id="first" url="https://example.com/acme/first.git" />'
    const second = '<Checked id="second" url="https://example.com/acme/second.git" />'
    const deploy = '<Run id="deploy" command="deploy" path="deploy.sh" />'
    const { on, disk } = machineWithDisk([first, second, deploy].join("\n\n"), {
      "/rb/deploy.sh": "echo 1",
    })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("first")
        yield* rb.run("second")
      }),
    )
    on.files["/rb/deploy.sh"] = "echo 2"
    const asked = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* disk.writeFile(RUNBOOK, [second, first, deploy].join("\n\n"))
        expect(yield* (yield* RunbookReloads).reload(session, "read", "watcher")).toEqual({
          _tag: "Reloaded",
        })
        const { trust } = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: trust.hash })
        return yield* askedAtLeast(2)
      }),
    )
    expect(asked).toEqual([
      "https://example.com/acme/second.git",
      "https://example.com/acme/first.git",
    ])
  })

  it("checks no run of a block the person reset before trusting the session", async () => {
    const checkedOf = (id: string) =>
      `<Checked id="${id}" url="https://example.com/acme/${id}.git" />`
    const deploy = '<Run id="deploy" command="deploy" path="deploy.sh" />'
    const { on, disk } = machineWithDisk(
      [checkedOf("reset"), checkedOf("kept"), deploy].join("\n\n"),
      { "/rb/deploy.sh": "echo 1" },
    )
    const made = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        const paths: string[] = []
        for (const block of ["reset", "kept"]) {
          yield* rb.run(block)
          const path = (yield* rb.task(block)).outputs.path
          if (path?._tag !== "Shown") throw new Error(`${block} gave no path`)
          paths.push(path.value)
        }
        return paths
      }),
    )
    await Effect.runPromise(Effect.forEach(made, (path) => disk.rm(path, { recursive: true })))
    on.files["/rb/deploy.sh"] = "echo 2"
    const seen = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* rb.reset("reset")
        const { trust } = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: trust.hash })
        yield* askedAtLeast(1)
        return { asked: yield* askedSoFar, reset: yield* rb.task("reset") }
      }),
    )
    expect(seen.asked).toEqual(["https://example.com/acme/kept.git"])
    expect(seen.reset.status).toEqual({ _tag: "Idle" })
    expect(seen.reset.notices).toBeUndefined()
  })

  it("goes on with a check after the request that began it has ended, tells what it changed, and saves it", async () => {
    const { on } = machineWithDisk(
      [
        '<Checked id="lost" url="https://example.com/acme/lost-slow.git" />',
        '<Run id="after" command="deploy" dependsOn="lost" />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.andThen(open, (rb) => Effect.andThen(rb.trust, rb.run("lost"))),
    )
    const told = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const { view } = yield* Fiber.join(yield* Effect.forkChild(open))
        yield* askedAtLeast(1)
        yield* Deferred.succeed(slowCheck.release, undefined)
        yield* eventAbout(view.session, "NoticesChanged", "lost")
        const page = yield* engine.readEvents({ session: view.session, timeoutMillis: 0 })
        return page.events.flatMap(({ event }) =>
          event._tag === "BlockStatusChanged" ? [[event.block, event.status._tag]] : [],
        )
      }),
    )
    expect(told.slice(-2)).toEqual([
      [blockId("lost"), "Idle"],
      [blockId("after"), "Blocked"],
    ])
    expect(on.database.events().filter(({ kind }) => kind === "run")).toEqual([])
  })

  it("keeps a run that started, or a reset, before the check answered: the answer is about a run the block no longer has", async () => {
    const { on } = machineWithDisk(
      [
        '<Checked id="ran" url="https://example.com/acme/ran-slow.git" />',
        '<Checked id="reset" url="https://example.com/acme/reset-slow.git" />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("ran")
        yield* rb.run("reset")
      }),
    )
    const after = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* askedAtLeast(2)
        yield* rb.run("ran")
        yield* rb.reset("reset")
        yield* Deferred.succeed(slowCheck.release, undefined)
        yield* Deferred.await(slowCheck.answered)
        yield* settle
        return { ran: yield* rb.task("ran"), reset: yield* rb.task("reset") }
      }),
    )
    expect(after.ran.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(after.ran.notices).toBeUndefined()
    expect(after.reset.status).toEqual({ _tag: "Idle" })
    expect(after.reset.notices).toBeUndefined()
  })
})

describe("a resumed script's outputs from an earlier run (BlockView.fromEarlierRun)", () => {
  const LOGINS = [
    '<Outside id="login" account="111" role="Admin" />',
    '<CloudLogin id="plain" account="111" role="Admin" />',
  ].join("\n\n")
  const READS_LOGIN =
    '<Script id="inspect" envFrom="login" command="deploy" outputs={["url", "secretToken"]} />'

  const signedInTo = (...logins: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      for (const login of logins) yield* rb.until(login, "Ready")
      return rb
    })

  const marksOf = (rb: Effect.Success<typeof open>, blocks: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const marks: Record<string, true | undefined> = {}
      for (const block of blocks) marks[block] = (yield* rb.task(block)).fromEarlierRun
      return marks
    })

  const IN_ENVIRONMENT = { providers: { cloud: inEnvironment } }

  it("marks the outputs a resumed script took back, when it read a sign-in, and drops the mark once it runs again", async () => {
    const on = machine([LOGINS, READS_LOGIN].join("\n\n"))
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        yield* rb.run("inspect")
        return yield* rb.task("inspect")
      }),
      IN_ENVIRONMENT,
    )
    expect(first.fromEarlierRun).toBeUndefined()

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        const taken = yield* rb.task("inspect")
        const status = yield* rb.status("inspect")
        yield* rb.run("inspect")
        return { taken, status, again: yield* rb.task("inspect") }
      }),
      IN_ENVIRONMENT,
    )
    expect(resumed.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(resumed.taken.fromEarlierRun).toBe(true)
    expect(resumed.taken.outputs).toEqual({
      url: { _tag: "Shown", value: "https://app" },
      secretToken: { _tag: "Hidden" },
    })
    expect(resumed.again.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(resumed.again.fromEarlierRun).toBeUndefined()
  })

  it("marks each block that reads a sign-in, and not one that reads nothing, or only waits for the marked one", async () => {
    const on = machine(
      [
        LOGINS,
        READS_LOGIN,
        '<Script id="plain-reader" envFrom="plain" command="deploy" outputs={["url"]} />',
        '<Script id="nothing" command="deploy" outputs={["url"]} />',
        '<Script id="waits" dependsOn="inspect" command="deploy" outputs={["url"]} />',
        '<Script id="no-outputs" envFrom="login" command="warns" />',
      ].join("\n\n"),
    )
    const names = ["inspect", "plain-reader", "nothing", "waits", "no-outputs"]
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login", "plain")
        for (const block of names) yield* rb.run(block)
      }),
      IN_ENVIRONMENT,
    )
    const marks = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login", "plain")
        return yield* marksOf(rb, names)
      }),
      IN_ENVIRONMENT,
    )
    expect(marks).toEqual({
      inspect: true,
      "plain-reader": true,
      nothing: undefined,
      waits: undefined,
      "no-outputs": undefined,
    })
  })

  it("marks a script that names the sign-in with an old `<cloud>AuthId` prop, which the parser reads as an `envFrom` source", async () => {
    const on = machine(
      [
        LOGINS,
        '<Script id="old-prop" awsAuthId="login" command="deploy" outputs={["url"]} />',
        '<Script id="plain-old-prop" awsAuthId="plain" command="deploy" outputs={["url"]} />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login", "plain")
        yield* rb.run("old-prop")
        yield* rb.run("plain-old-prop")
      }),
      IN_ENVIRONMENT,
    )
    const marks = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login", "plain")
        return yield* marksOf(rb, ["old-prop", "plain-old-prop"])
      }),
      IN_ENVIRONMENT,
    )
    expect(marks).toEqual({ "old-prop": true, "plain-old-prop": true })
  })

  it("marks a script that reads the outputs of a marked script, and keeps the mark when the one it read runs again, until it runs itself", async () => {
    const on = machine(
      [
        LOGINS,
        READS_LOGIN,
        '<Script id="downstream" env={{ URL: "{{ .outputs.inspect.url }}" }} command="deploy" outputs={["url"]} />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        yield* rb.run("inspect")
        yield* rb.run("downstream")
      }),
      IN_ENVIRONMENT,
    )
    const seen = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        const resumed = yield* marksOf(rb, ["inspect", "downstream"])
        yield* rb.run("inspect")
        const upstreamRan = yield* marksOf(rb, ["inspect", "downstream"])
        yield* rb.run("downstream")
        return { resumed, upstreamRan, downstreamRan: yield* marksOf(rb, ["downstream"]) }
      }),
      IN_ENVIRONMENT,
    )
    expect(seen.resumed).toEqual({ inspect: true, downstream: true })
    expect(seen.upstreamRan).toEqual({ inspect: undefined, downstream: true })
    expect(seen.downstreamRan).toEqual({ downstream: undefined })
  })

  it("marks a script that works in a repository a block made, but not the block that made it", async () => {
    const on = machine(
      [
        '<Checked id="clone" url="https://example.com/acme/repo.git" />',
        '<Script id="scan" repository="clone" command="deploy" outputs={["url"]} />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("clone")
        yield* rb.run("scan")
      }),
    )
    const marks = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return yield* marksOf(rb, ["clone", "scan"])
      }),
    )
    expect(marks).toEqual({ clone: undefined, scan: true })
  })

  it("keeps the mark when a rerun is cancelled, as the outputs are the earlier run's still, and drops it when the rerun fails, which withdraws them", async () => {
    const on = machine(
      [
        LOGINS,
        '<Script id="hangs" envFrom="login" command="deployThenHang" outputs={["url", "secretToken"]} />',
        '<Script id="fails" envFrom="login" command="deployThenFail" outputs={["url", "secretToken"]} />',
      ].join("\n\n"),
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        yield* rb.run("hangs")
        yield* rb.run("fails")
      }),
      IN_ENVIRONMENT,
    )
    const seen = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* signedInTo("login")
        yield* rb.start("hangs")
        yield* engine.cancelBlock({ session: rb.view.session, block: blockId("hangs") })
        yield* rb.run("fails")
        return { hangs: yield* rb.task("hangs"), fails: yield* rb.task("fails") }
      }),
      IN_ENVIRONMENT,
    )
    expect(seen.hangs.status).toEqual({ _tag: "Failed", error: new TaskCancelled({}) })
    expect(seen.hangs.keptOutputs).toBe(true)
    expect(seen.hangs.fromEarlierRun).toBe(true)
    expect(seen.fails.status._tag).toBe("Failed")
    expect(seen.fails.outputs).toEqual({})
    expect(seen.fails.fromEarlierRun).toBeUndefined()
  })

  it("leaves a cancelled rerun of a run this session made unmarked: the outputs it keeps are this session's", async () => {
    const on = machine(
      [
        LOGINS,
        '<Script id="hangs" envFrom="login" command="deployThenHang" outputs={["url", "secretToken"]} />',
      ].join("\n\n"),
    )
    const kept = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* signedInTo("login")
        yield* rb.run("hangs")
        yield* rb.start("hangs")
        yield* engine.cancelBlock({ session: rb.view.session, block: blockId("hangs") })
        return yield* rb.task("hangs")
      }),
      IN_ENVIRONMENT,
    )
    expect(kept.keptOutputs).toBe(true)
    expect(kept.fromEarlierRun).toBeUndefined()
  })

  it("leaves a block reset after the session resumed unmarked: a reset withdraws the outputs and the run", async () => {
    const on = machine([LOGINS, READS_LOGIN].join("\n\n"))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        yield* rb.run("inspect")
      }),
      IN_ENVIRONMENT,
    )
    const reset = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        yield* rb.reset("inspect")
        return yield* rb.task("inspect")
      }),
      IN_ENVIRONMENT,
    )
    expect(reset.status).toEqual({ _tag: "Idle" })
    expect(reset.fromEarlierRun).toBeUndefined()
  })

  describe("a form's fields that read those outputs", () => {
    const FORM_READING_INSPECT = [
      '<Form id="pick">',
      "```yaml",
      "- name: url",
      "  type: string",
      '  default: "{{ .outputs.inspect.url }}"',
      "- name: region",
      "  type: enum",
      "  options: { _tag: FromOutput, block: inspect, output: names }",
      "- name: typed",
      "  type: string",
      "- name: plain",
      "  type: string",
      "  default: fixed",
      "```",
      "</Form>",
    ].join("\n")
    const RUNBOOK_FORM = [
      LOGINS,
      '<Script id="inspect" envFrom="login" command="urlAndNames" outputs={["url", "names"]} />',
      FORM_READING_INSPECT,
    ].join("\n\n")

    const fieldMarks = (rb: Effect.Success<typeof open>) =>
      Effect.map(rb.form("pick"), ({ fields = [] }) =>
        Object.fromEntries(fields.map((field) => [field.name, field.fromEarlierRun])),
      )

    it("name the block a field's options or linked default read, until it runs again, and are told when that changes", async () => {
      const on = machine(RUNBOOK_FORM)
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* signedInTo("login")
          yield* rb.run("inspect")
        }),
        IN_ENVIRONMENT,
      )
      const seen = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* signedInTo("login")
          yield* rb.set("pick", { typed: "{{ .outputs.inspect.url }}/x" })
          const resumed = yield* fieldMarks(rb)
          yield* rb.run("inspect")
          const ran = yield* fieldMarks(rb)
          return { resumed, ran, events: yield* rb.close }
        }),
        IN_ENVIRONMENT,
      )
      expect(seen.resumed).toEqual({
        url: [blockId("inspect")],
        region: [blockId("inspect")],
        typed: [blockId("inspect")],
        plain: undefined,
      })
      expect(seen.ran).toEqual({
        url: undefined,
        region: undefined,
        typed: undefined,
        plain: undefined,
      })
      expect(
        seen.events.filter(({ event }) => event._tag === "FieldsChanged" && event.block === "pick"),
      ).not.toEqual([])
    })

    it("drop the block of a chip the person replaced with a value, and keep it for a chip of another field that reads it", async () => {
      const on = machine(
        [
          LOGINS,
          '<Script id="inspect" envFrom="login" command="urlAndNames" outputs={["url", "names"]} />',
          [
            '<Form id="pick">',
            "```yaml",
            "- name: url",
            "  type: string",
            '  default: "{{ .outputs.inspect.url }}"',
            "- name: mirror",
            "  type: string",
            '  default: "{{ .outputs.inspect.url }}"',
            "- name: typed",
            "  type: string",
            "```",
            "</Form>",
          ].join("\n"),
        ].join("\n\n"),
      )
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* signedInTo("login")
          yield* rb.run("inspect")
        }),
        IN_ENVIRONMENT,
      )
      const seen = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* signedInTo("login")
          yield* rb.set("pick", { typed: "{{ .outputs.inspect.url }}/x" })
          const before = yield* fieldMarks(rb)
          yield* rb.enterPart("pick", "url", "outputs.inspect.url", "https://mine")
          const urlReplaced = yield* fieldMarks(rb)
          yield* rb.enterPart("pick", "typed", "outputs.inspect.url", "https://mine")
          return { before, urlReplaced, typedReplaced: yield* fieldMarks(rb) }
        }),
        IN_ENVIRONMENT,
      )
      const inspect = blockId("inspect")
      expect(seen.before).toEqual({ url: [inspect], mirror: [inspect], typed: [inspect] })
      expect(seen.urlReplaced).toEqual({ url: undefined, mirror: [inspect], typed: [inspect] })
      expect(seen.typedReplaced).toEqual({ url: undefined, mirror: [inspect], typed: undefined })
    })

    it("keep a block while another chip of the field still reads it, and name only the blocks whose chips are left", async () => {
      const on = machine(
        [
          LOGINS,
          '<Script id="inspect" envFrom="login" command="urlAndNames" outputs={["url", "names"]} />',
          '<Script id="scan" envFrom="login" command="urlAndNames" outputs={["url", "names"]} />',
          [
            '<Form id="pick">',
            "```yaml",
            "- name: both",
            "  type: string",
            '  default: "{{ .outputs.inspect.url }} {{ .outputs.inspect.names }} {{ .outputs.scan.url }}"',
            "```",
            "</Form>",
          ].join("\n"),
        ].join("\n\n"),
      )
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* signedInTo("login")
          yield* rb.run("inspect")
          yield* rb.run("scan")
        }),
        IN_ENVIRONMENT,
      )
      const seen = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* signedInTo("login")
          yield* rb.enterPart("pick", "both", "outputs.inspect.url", "https://mine")
          const oneOfTwo = yield* fieldMarks(rb)
          yield* rb.enterPart("pick", "both", "outputs.inspect.names", "mine")
          const bothOfInspect = yield* fieldMarks(rb)
          yield* rb.enterPart("pick", "both", "outputs.scan.url", "mine")
          return { oneOfTwo, bothOfInspect, all: yield* fieldMarks(rb) }
        }),
        IN_ENVIRONMENT,
      )
      const inspect = blockId("inspect")
      const scan = blockId("scan")
      expect(seen.oneOfTwo).toEqual({ both: [inspect, scan] })
      expect(seen.bothOfInspect).toEqual({ both: [scan] })
      expect(seen.all).toEqual({ both: undefined })
    })

    it("name nothing in a session that ran the block itself", async () => {
      const seen = await start(
        machine(RUNBOOK_FORM),
        Effect.gen(function* () {
          const rb = yield* signedInTo("login")
          yield* rb.run("inspect")
          return yield* fieldMarks(rb)
        }),
        IN_ENVIRONMENT,
      )
      expect(Object.values(seen)).toEqual([undefined, undefined, undefined, undefined])
    })
  })
})

describe("resuming a session's form fields", () => {
  const form = (defaults: {
    readonly region: string
    readonly count: number
    readonly tags: ReadonlyArray<string>
    readonly note?: string
  }) =>
    [
      '<Form id="form">',
      "```yaml",
      "- name: region",
      "  type: string",
      `  default: ${defaults.region}`,
      "- name: count",
      "  type: int",
      `  default: ${defaults.count}`,
      "- name: debug",
      "  type: bool",
      "- name: tags",
      "  type: list",
      `  default: [${defaults.tags.join(", ")}]`,
      "- name: note",
      "  type: string",
      ...(defaults.note === undefined ? [] : [`  default: ${defaults.note}`]),
      "```",
      "</Form>",
    ].join("\n")

  const OLD = { region: "us-west-2", count: 3, tags: ["web"] }
  const NEW = { region: "us-east-1", count: 4, tags: ["web", "cache"], note: "hello" }

  const resumedValues = (on: Machine) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return valuesOf((yield* rb.form("form")).fields)
      }),
    )

  const shown = (value: FieldValue) => ({ _tag: "Shown", value })

  it("starts a field nobody edited from the runbook's current default, and keeps one the person edited", async () => {
    const on = machine(form(OLD))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { count: 5, debug: true, tags: ["web", "db"] })
      }),
    )
    on.files[RUNBOOK] = form(NEW)

    const values = await resumedValues(on)
    expect(values["region"]).toEqual(shown("us-east-1"))
    expect(values["note"]).toEqual(shown("hello"))
    expect(values["count"]).toEqual(shown(5))
    expect(values["debug"]).toEqual(shown(true))
    expect(values["tags"]).toEqual(shown(["web", "db"]))
  })

  it("keeps a field the person cleared, and takes the current default for one they set back to the default it had", async () => {
    const on = machine(form(OLD))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "", count: 5 })
        yield* rb.set("form", { count: 3 })
      }),
    )
    on.files[RUNBOOK] = form(NEW)

    const values = await resumedValues(on)
    expect(values["region"]).toEqual(shown(""))
    expect(values["count"]).toEqual(shown(4))
  })

  it("keeps what was saved when the runbook's default has not changed, as it was", async () => {
    const on = machine(form(OLD))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { count: 5 })
      }),
    )
    const values = await resumedValues(on)
    expect(values["region"]).toEqual(shown("us-west-2"))
    expect(values["count"]).toEqual(shown(5))
    expect(values["tags"]).toEqual(shown(["web"]))
  })

  it("starts it from the current default again after a second resume, edited or not as before", async () => {
    const on = machine(form(OLD))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { count: 5 })
      }),
    )
    on.files[RUNBOOK] = form(NEW)
    expect((await resumedValues(on))["region"]).toEqual(shown("us-east-1"))
    on.files[RUNBOOK] = form({ ...NEW, region: "eu-west-1", count: 9 })
    const again = await resumedValues(on)
    expect(again["region"]).toEqual(shown("eu-west-1"))
    expect(again["count"]).toEqual(shown(5))
  })
})

describe("values entered in place of outputs a task's env reads", () => {
  const USE =
    '<Script id="use" command="none" env={{ URL: "{{ .outputs.deploy.url }}", PICKED: "{{ .outputs.pick.PATH }}" }} />'
  const runbook = (secret: boolean) =>
    [DEPLOY, secret ? '<Picker id="pick" secret />' : '<Picker id="pick" />', USE].join("\n\n")

  const useNow = (session: SessionId) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const view = yield* engine.getSession({ session })
      const [next] = view.shown.flatMap((shown) =>
        shown.nextRun === undefined ? [] : [shown.nextRun],
      )
      const block = yield* engine.getBlock({ session, block: blockId("use") })
      return {
        env: Object.fromEntries(
          (next?.env ?? []).map(({ name, parts }) => [
            name,
            parts.map((part) => (part._tag === "Text" ? part.text : part.state)),
          ]),
        ),
        status: statusOf(block)?._tag,
      }
    })

  const ENTERED: Record<string, Array<string | ReferenceState>> = {
    URL: [{ _tag: "Entered", value: { _tag: "Shown", value: "https://typed" } }],
    PICKED: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
  }

  it("stay through a reload and a resume, one entered for a sensitive output Hidden after the output no longer is, and the task waits for neither block", async () => {
    const on = machine(runbook(true))
    const first = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.set("pick", { path: "secret-folder" })
        yield* rb.run("pick")
        const { session } = rb.view
        const answer = yield* engine.enterOutputs({
          session,
          block: blockId("use"),
          outputs: [
            { block: blockId("deploy"), key: "url", value: "https://typed" },
            { block: blockId("pick"), key: "PATH", value: "typed-SECRET" },
          ],
        })
        const entered = yield* useNow(session)
        on.files[RUNBOOK] = runbook(false)
        yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        yield* rb.set("pick", { path: "folder" })
        yield* rb.run("pick")
        const reloaded = yield* useNow(session)
        return { answer, entered, reloaded, events: yield* rb.close }
      }),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        const now = yield* useNow(rb.view.session)
        yield* rb.close
        return now
      }),
    )
    expect(first.answer).toEqual({ rejected: [] })
    expect(first.entered).toEqual({ env: ENTERED, status: "Idle" })
    expect(first.reloaded).toEqual({ env: ENTERED, status: "Idle" })
    expect(resumed).toEqual({ env: ENTERED, status: "Idle" })
    expect(JSON.stringify(first.events)).not.toContain("typed-SECRET")
  })

  it("go once taken out, and a resumed session has none", async () => {
    const on = machine(runbook(false))
    await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.trust
        const target = { session: rb.view.session, block: blockId("use") }
        yield* engine.enterOutputs({
          ...target,
          outputs: [{ block: blockId("deploy"), key: "url", value: "https://typed" }],
        })
        yield* engine.enterOutputs({
          ...target,
          outputs: [{ block: blockId("deploy"), key: "url", value: null }],
        })
        yield* rb.close
      }),
    )
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        return yield* useNow(rb.view.session)
      }),
    )
    expect(resumed.env["URL"]).toEqual([{ _tag: "Waiting" }])
    expect(on.database.events().filter((row) => row.kind === "entered")).toEqual([])
  })
})

describe("trusting a runbook until it changes while a reload lands", () => {
  const BLOCK = '<Checked id="kept" url="https://example.com/acme/kept.git" />'
  it("remembers no trust when a reload lands between the person's trust and the remembering", async () => {
    const on = machine(BLOCK)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("kept")
      }),
    )
    await Effect.runPromise(
      Effect.flatMap(SessionDatabase, (db) => db.forgetTrust(RUNBOOK)).pipe(
        Effect.provide(on.database.layer),
      ),
    )
    const waiting = Effect.runSync(Deferred.make<void>())
    const gate = Effect.runSync(Deferred.make<void>())
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine
        const opened = yield* engine.openSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error("did not open")
        const { session, trust } = opened.session
        const trusting = yield* Effect.forkChild(
          engine.trustSession({ session, hash: trust.hash, remember: true }),
        )
        yield* Deferred.await(waiting).pipe(Effect.timeout(Duration.seconds(5)))
        on.files[RUNBOOK] = `${BLOCK}\n\nA line no one has read.\n`
        yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        yield* Deferred.succeed(gate, undefined)
        const trusted = yield* Fiber.join(trusting)
        return {
          trusted,
          read: trust.hash,
          now: (yield* engine.getSession({ session })).trust.hash,
        }
      }).pipe(
        Effect.provide(
          Engine.layer({
            registry: REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
            liveEnvironment: {
              now: Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(gate)).pipe(
                Effect.as({}),
              ),
              freshPath: Effect.succeedNone,
            },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore({ database: on.database })),
        Effect.provide(on.fileSystem),
        Effect.provideService(Caller, { origin: "person" }),
      ),
    )
    const rows = on.database.rememberedTrust().map((row) => JSON.parse(row.hashes).combined)
    expect(result.now).not.toBe(result.read)
    expect(rows).toEqual([])
  })
})

describe("a person's mark that a block is done (MarkDone)", () => {
  const EACH_CLASS = [
    '<Note id="note" title="Read me" />',
    FORM,
    DEPLOY,
    '<CloudLogin id="cloud" />',
  ]
  const EACH = ["note", "form", "deploy", "cloud"]

  const markedIn = (view: {
    readonly blocks: ReadonlyArray<BlockSummary>
  }): ReadonlyArray<string> =>
    view.blocks.flatMap((block) => (block.markedDone === true ? [block.block] : []))

  const marksIn = (events: ReadonlyArray<EventEnvelope>): ReadonlyArray<Record<string, unknown>> =>
    events.flatMap(({ event }) =>
      event._tag === "MarkedDoneChanged" || event._tag === "SessionFinished" ? [event] : [],
    )

  const savedMarks = (on: Machine) =>
    on.database
      .events()
      .filter(({ kind }) => kind === "markedDone")
      .map(({ block }) => block)
      .sort()

  it("marks a block of each class done and takes a mark off, each with its MarkedDoneChanged, the statuses as they were; a mark the block holds logs nothing", async () => {
    const result = await start(
      machine(EACH_CLASS.join("\n\n")),
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        for (const id of EACH) yield* rb.mark(id, true)
        yield* rb.mark("deploy", true)
        const marked = yield* engine.getSession({ session })
        const views = yield* Effect.forEach(EACH, (id) =>
          engine.getBlock({ session, block: blockId(id) }),
        )
        yield* rb.mark("form", false)
        yield* rb.mark("form", false)
        const after = yield* engine.getSession({ session })
        return { before: rb.view, marked, views, after, events: yield* rb.close }
      }),
    )
    expect(markedIn(result.before)).toEqual([])
    expect(markedIn(result.marked)).toEqual(EACH)
    expect(result.views.map(({ markedDone }) => markedDone)).toEqual([true, true, true, true])
    expect(markedIn(result.after)).toEqual(["note", "deploy", "cloud"])
    const statuses = (view: { readonly blocks: ReadonlyArray<BlockSummary> }) =>
      view.blocks.map((block) => ("status" in block ? block.status : undefined))
    expect(statuses(result.after)).toEqual(statuses(result.before))
    expect(marksIn(result.events)).toEqual([
      ...EACH.map((id) => ({ _tag: "MarkedDoneChanged", block: id, markedDone: true })),
      { _tag: "MarkedDoneChanged", block: "form" },
    ])
    const firstMark = result.events.findIndex(({ event }) => event._tag === "MarkedDoneChanged")
    expect(
      result.events.slice(firstMark).filter(({ event }) => event._tag === "BlockStatusChanged"),
    ).toEqual([])
  })

  it("is saved, and a resumed session has it, but not one taken off, even first thing after the resume", async () => {
    const on = machine(EACH_CLASS.join("\n\n"))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.mark("deploy", true)
        yield* rb.mark("note", true)
        yield* rb.close
      }),
    )
    expect(savedMarks(on)).toEqual(["deploy", "note"])
    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.mark("note", false)
        yield* rb.close
        return rb.view
      }),
    )
    expect(resumed.resumed).toBeDefined()
    expect(markedIn(resumed)).toEqual(["note", "deploy"])
    expect(savedMarks(on)).toEqual(["deploy"])
    const again = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(again.session).toBe(resumed.session)
    expect(markedIn(again)).toEqual(["deploy"])
  })

  it("goes with a reset of its block, a task's or a form's, which logs that it went, and is no longer saved", async () => {
    const on = machine(EACH_CLASS.join("\n\n"))
    const first = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.mark("deploy", true)
        yield* rb.mark("form", true)
        yield* rb.mark("note", true)
        yield* rb.reset("deploy")
        yield* rb.reset("form")
        const view = yield* engine.getSession({ session: rb.view.session })
        return { view, events: yield* rb.close }
      }),
    )
    expect(markedIn(first.view)).toEqual(["note"])
    expect(marksIn(first.events).slice(3)).toEqual([
      { _tag: "MarkedDoneChanged", block: "deploy" },
      { _tag: "MarkedDoneChanged", block: "form" },
    ])
    expect(savedMarks(on)).toEqual(["note"])
    const resumed = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(markedIn(resumed)).toEqual(["note"])
  })

  it("finishes the session when it marks done a task that finishes it, untrusted too, once: taking it off leaves it finished, and the next open starts a new session", async () => {
    const on = machine(`${FORM}\n\n<Wrap id="done" />`)
    const first = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* rb.mark("form", true)
        const notYet = (yield* engine.getSession({ session })).finished
        yield* rb.mark("done", true)
        const finished = (yield* engine.getSession({ session })).finished
        yield* rb.mark("done", false)
        yield* rb.mark("done", true)
        const view = yield* engine.getSession({ session })
        return { notYet, finished, view, events: yield* rb.close }
      }),
    )
    expect(first.notYet).toBeUndefined()
    expect(first.finished?.block).toBe(blockId("done"))
    expect(first.view.finished).toEqual(first.finished)
    expect(markedIn(first.view)).toEqual(["form", "done"])
    expect(marksIn(first.events)).toEqual([
      { _tag: "MarkedDoneChanged", block: "form", markedDone: true },
      { _tag: "MarkedDoneChanged", block: "done", markedDone: true },
      { _tag: "SessionFinished", block: "done" },
      { _tag: "MarkedDoneChanged", block: "done" },
      { _tag: "MarkedDoneChanged", block: "done", markedDone: true },
    ])
    const [marked, finished] = first.events.filter(
      ({ event }) =>
        (event._tag === "MarkedDoneChanged" && event.block === "done") ||
        event._tag === "SessionFinished",
    )
    expect(finished?.sequence).toBe((marked?.sequence ?? 0) + 1)
    expect(finished?.at).toEqual(first.finished?.at)
    expect(on.database.sessions().map((row) => row.finishedAt)).toEqual([
      Option.some(DateTime.toEpochMillis(first.finished!.at)),
    ])
    const second = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(second.session).not.toBe(first.view.session)
    expect(second.previousFinished?.at).toEqual(first.finished?.at)
    expect(markedIn(second)).toEqual([])
  })

  it("finishes nothing when it marks done a task that does not finish the session", async () => {
    const view = await start(
      machine(DEPLOY),
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.mark("deploy", true)
        return yield* engine.getSession({ session: rb.view.session })
      }),
    )
    expect(markedIn(view)).toEqual(["deploy"])
    expect(view.finished).toBeUndefined()
  })

  it("follows its block's id through a reload that starts the block over, and goes, saved too, with an id the runbook drops", async () => {
    const on = machine(`${DEPLOY}\n\n<Run id="gone" command="deploy" />`)
    const reloaded = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.mark("deploy", true)
        yield* rb.mark("gone", true)
        on.files[RUNBOOK] = '<Run id="deploy" command="half" outputs={["url", "secretToken"]} />'
        expect(yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")).toEqual({
          _tag: "Reloaded",
        })
        const view = yield* engine.getSession({ session: rb.view.session })
        yield* rb.close
        return view
      }),
    )
    expect(markedIn(reloaded)).toEqual(["deploy"])
    expect(savedMarks(on)).toEqual(["deploy"])
    const resumed = await start(
      on,
      Effect.map(open, (rb) => rb.view),
    )
    expect(markedIn(resumed)).toEqual(["deploy"])
  })

  it("in a trusted session runs nothing and satisfies nothing: what waits for the marked block stays blocked and refused, its script never runs, and a sign-out leaves a sign-in's mark", async () => {
    const on = machine(
      [
        '<Run id="first" command="counted" outputs={["url"]} />',
        '<Run id="second" command="deploy" dependsOn="first" />',
        PINNED,
      ].join("\n\n"),
    )
    const waitingForFirst = {
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("first"), capability: "run" }],
    } as const
    const result = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* rb.trust
        yield* rb.until("cloud", "Ready")
        const before = { first: yield* rb.status("first"), second: yield* rb.status("second") }
        yield* rb.mark("first", true)
        yield* rb.mark("cloud", true)
        yield* engine.waitForBlock({ session, block: blockId("first"), timeoutMillis: 5_000 })
        const marked = {
          first: yield* rb.status("first"),
          second: yield* rb.status("second"),
          refused: yield* rb.start("second"),
          runs: counted.runs,
        }
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", "SignedOut")
        const signedOut = yield* engine.getSession({ session })
        const signedOutMarks = savedMarks(on)
        yield* rb.run("first")
        const ran = { runs: counted.runs, second: yield* rb.status("second") }
        return { before, marked, signedOut, signedOutMarks, ran, events: yield* rb.close }
      }),
      { providers: { cloud: inEnvironment } },
    )
    expect(result.before).toEqual({ first: { _tag: "Idle" }, second: waitingForFirst })
    expect(result.marked.runs).toBe(0)
    expect(result.marked.first).toEqual({ _tag: "Idle" })
    expect(result.marked.second).toEqual(waitingForFirst)
    expect(result.marked.refused).toEqual({ _tag: "Refused", reason: waitingForFirst })
    expect(markedIn(result.signedOut)).toEqual(["first", "cloud"])
    expect(result.signedOutMarks).toEqual(["cloud", "first"])
    expect(result.ran).toEqual({ runs: 1, second: { _tag: "Idle" } })
    expect(marksIn(result.events)).toEqual([
      { _tag: "MarkedDoneChanged", block: "first", markedDone: true },
      { _tag: "MarkedDoneChanged", block: "cloud", markedDone: true },
    ])
  })
})

describe("a session the app cannot encrypt", () => {
  const LINKED = [
    '<Form id="linked">',
    "```yaml",
    "- name: from",
    "  type: string",
    '  default: "{{ .outputs.deploy.url }}"',
    "- name: typed",
    "  type: string",
    "```",
    "</Form>",
  ].join("\n")
  const RUNBOOK_LINKED = `${DEPLOY}\n\n${LINKED}`
  const rowsOf = (on: Machine, block: string) =>
    on.database
      .events()
      .filter((row) => row.block === block)
      .map((row) => row.kind)
      .sort()
  const savedEarlier = async (on: Machine) => {
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.set("linked", { typed: "by-hand" })
        yield* rb.run("linked")
      }),
    )
    return on.database.events()
  }
  const putBack = (on: Machine, rows: ReadonlyArray<EventRow>) =>
    Effect.sync(() => {
      for (const row of rows) on.database.put(row)
    })

  it("keeps a form's saved entries when it works a linked value out again, the form untouched", async () => {
    const on = machine(RUNBOOK_LINKED)
    const rows = await savedEarlier(on)
    const shown = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* settle
        yield* putBack(on, rows)
        yield* rb.run("deploy")
        yield* settle
        return JSON.stringify((yield* rb.form("linked")).fields)
      }),
      { cipher: { available: false } },
    )
    expect(shown).toContain("https://app")
    expect(rowsOf(on, "linked")).toEqual(["run", "values"])
  })

  it("keeps every saved entry through a reload that nobody made a change before", async () => {
    const on = machine(RUNBOOK_LINKED)
    const rows = await savedEarlier(on)
    await start(
      on,
      Effect.gen(function* () {
        const reloads = yield* RunbookReloads
        const rb = yield* open
        yield* rb.trust
        yield* settle
        yield* putBack(on, rows)
        on.files[RUNBOOK] = `${RUNBOOK_LINKED}\n\nMore words.`
        expect(yield* reloads.reload(rb.view.session, "read", "watcher")).toEqual({
          _tag: "Reloaded",
        })
        yield* settle
      }),
      { cipher: { available: false } },
    )
    expect(rowsOf(on, "linked")).toEqual(["run", "values"])
    expect(rowsOf(on, "deploy")).toEqual(["run"])
  })
})

describe("what a session the app cannot encrypt deletes", () => {
  const LOCKED = { cipher: { available: false, key: 2 } }
  const STEPS = `${FORM}\n\n${DEPLOY}\n\n<Run id="other" command="deploy" />`
  const rows = (on: Machine) =>
    on.database
      .events()
      .filter((row) => row.kind !== "owned")
      .map((row) => `${row.block}:${row.kind}`)
      .sort()
  const UNSAVED = ":unsaved"
  const EVERY = [":overview", "deploy:run", "form:run", "form:values", "other:run"]
  type Rb = Effect.Success<typeof open>

  const saved = async (runbook = STEPS) => {
    const on = machine(runbook)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1", token: "form-SECRET" })
        yield* rb.run("form")
        yield* rb.run("deploy")
        yield* rb.run("other")
      }),
    )
    return on
  }
  const lockedly = (
    on: Machine,
    act: (
      rb: Rb,
    ) => Effect.Effect<unknown, unknown, Engine | RunbookReloads | Caller | SettingsStore>,
  ) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* act(rb)
        yield* settle
        return { view: rb.view, events: yield* rb.close }
      }),
      LOCKED,
    )
  const reopened = (on: Machine) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        return {
          resumed: rb.view.resumed,
          notSaved: rb.view.notSaved,
          form: yield* rb.form("form"),
          deploy: yield* rb.task("deploy"),
          other: yield* rb.task("other"),
        }
      }),
    )

  const confirmAsAgent = (rb: Rb) =>
    Effect.flatMap(Engine, (engine) =>
      Effect.provideService(
        engine.confirmValues({ session: rb.view.session, block: blockId("form") }),
        Caller,
        { origin: "agent" },
      ),
    )

  it("says so from the first view, and deletes nothing when nobody does anything", async () => {
    const on = await saved()
    const locked = await lockedly(on, () => Effect.void)
    expect(locked.view.notSaved).toEqual({
      message: expect.stringContaining("Your progress isn't being saved."),
      unencrypted: true,
    })
    expect(locked.view.resumed?.problems).toEqual([
      { _tag: "Unreadable", blocks: [blockId("form"), blockId("deploy"), blockId("other")] },
    ])
    expect(locked.view.resumed?.unsaved).toBeUndefined()
    expect(rows(on)).toEqual(EVERY)
    const fresh = machine(STEPS)
    const untrusted = await start(fresh, open, LOCKED)
    expect(untrusted.view.notSaved?.unencrypted).toBe(true)

    const after = await reopened(on)
    expect(after.notSaved).toBeUndefined()
    expect(after.resumed?.unsaved).toBeUndefined()
    expect(after.resumed?.problems).toEqual([])
    expect(after.form.status?._tag).toBe("Done")
    expect(valuesOf(after.form.fields)["region"]).toEqual({ _tag: "Shown", value: "eu-west-1" })
    expect(after.deploy.status?._tag).toBe("Done")
    expect(after.deploy.log?.lines.map(({ text }) => text)).toEqual(["deploying"])
  })

  it("forgets all that was saved of a step run again, keeps the rest, and says so once", async () => {
    const on = await saved()
    await lockedly(on, (rb) => rb.run("deploy"))
    expect(rows(on)).toEqual([UNSAVED, "form:run", "form:values", "other:run"])

    const after = await reopened(on)
    expect(after.resumed?.unsaved).toBe(true)
    expect(after.deploy.status?._tag).not.toBe("Done")
    expect(after.other.status?._tag).toBe("Done")
    expect(after.form.status?._tag).toBe("Done")
    expect((await reopened(on)).resumed?.unsaved).toBeUndefined()
  })

  it("keeps a step done while progress isn't saved on a session that goes behind another and comes back", async () => {
    const other = "/rb/other/runbook.mdx"
    const on = machine(STEPS, { [other]: FORM })
    await start(
      on,
      Effect.flatMap(open, (rb) => Effect.andThen(rb.trust, rb.run("deploy"))),
    )
    const found = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("deploy")
        yield* engine.openSession({ path: other })
        const { session } = rb.view
        const back = yield* engine.resumeSession({ session })
        const asked = yield* engine.getSession({ session })
        const deploy = yield* rb.task("deploy")
        return {
          deploy: [deploy.status?._tag, deploy.log?.lines.map(({ text }) => text)],
          notSaved: [
            back._tag === "Opened" ? back.session.notSaved?.unencrypted : back._tag,
            asked.notSaved?.unencrypted,
          ],
        }
      }),
      LOCKED,
    )
    expect(found).toEqual({ deploy: ["Done", ["deploying"]], notSaved: [true, true] })
  })

  it("still tells a person why a step was reset after an agent opened the session first", async () => {
    const on = await saved()
    await lockedly(on, (rb) => rb.run("deploy"))
    const agents = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* Effect.provideService(open, Caller, { origin: "agent" })
        yield* rb.close
        return rb.view
      }),
    )
    expect(agents.resumed?.unsaved).toBe(true)

    const after = await reopened(on)
    expect(after.resumed?.unsaved).toBe(true)
    expect((await reopened(on)).resumed?.unsaved).toBeUndefined()
  })

  it.each([
    ["a person's value", "person"],
    ["an agent's value", "agent"],
  ] as const)("forgets a form's values and submit after %s", async (_, origin) => {
    const on = await saved()
    await lockedly(on, (rb) =>
      Effect.provideService(rb.set("form", { region: "us-east-2" }), Caller, { origin }),
    )
    expect(rows(on)).toEqual([UNSAVED, "deploy:run", "other:run"])
    const after = await reopened(on)
    expect(valuesOf(after.form.fields)).toEqual({})
    expect(after.form.status?._tag).not.toBe("Done")
    expect(after.deploy.status?._tag).toBe("Done")
  })

  it.each([
    ["an agent's confirmation", confirmAsAgent, [UNSAVED, "deploy:run", "other:run"]],
    ["a submit", (rb: Rb) => rb.run("form"), [UNSAVED, "deploy:run", "other:run"]],
    [
      "a step's reset",
      (rb: Rb) => Effect.andThen(rb.run("deploy"), rb.reset("deploy")),
      [UNSAVED, "form:run", "form:values", "other:run"],
    ],
    [
      "a mark as done",
      (rb: Rb) => rb.mark("other", true),
      [UNSAVED, "deploy:run", "form:run", "form:values"],
    ],
  ] as const)("counts %s as somebody's change", async (_, act, left) => {
    const on = await saved()
    await lockedly(on, act)
    expect(rows(on)).toEqual([...left])
  })

  it.each<[string, "person" | "agent", Readonly<Record<string, string>>, ReadonlyArray<string>]>([
    ["forgets", "agent", { region: "us-east-1" }, [UNSAVED, "deploy:run", "other:run"]],
    ["forgets", "person", { region: "us-east-1" }, [UNSAVED, "deploy:run", "other:run"]],
    ["keeps", "agent", { regoin: "us-east-1" }, EVERY],
  ])(
    "%s a form's saved values when, unable to read them, it takes from %s %o",
    async (_, origin, given, left) => {
      const on = await saved(
        STEPS.replace("  type: string", "  type: string\n  default: us-east-1"),
      )
      await lockedly(on, (rb) => Effect.provideService(rb.set("form", given), Caller, { origin }))
      expect(rows(on)).toEqual([...left])
    },
  )

  it("brings back the other mark when one is taken off", async () => {
    const on = machine(STEPS)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.mark("deploy", true)
        yield* rb.mark("other", true)
      }),
    )
    await lockedly(on, (rb) => Effect.andThen(rb.mark("deploy", true), rb.mark("deploy", false)))
    const after = await reopened(on)
    expect([after.deploy.markedDone, after.other.markedDone]).toEqual([undefined, true])
  })

  it("forgets values entered in place of an output", async () => {
    const on = machine(
      `${DEPLOY}\n\n<Script id="use" command="none" env={{ URL: "{{ .outputs.deploy.url }}" }} />`,
    )
    const enter = (rb: Rb, value: string) =>
      Effect.flatMap(Engine, (engine) =>
        engine.enterOutputs({
          session: rb.view.session,
          block: blockId("use"),
          outputs: [{ block: blockId("deploy"), key: "url", value }],
        }),
      )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        expect(yield* enter(rb, "https://one")).toEqual({ rejected: [] })
      }),
    )
    expect(rows(on)).toContain("use:entered")
    await lockedly(on, (rb) => enter(rb, "https://two"))
    expect(rows(on)).toEqual([UNSAVED])
  })

  it("forgets the ticks on a tick, and keeps them through a look", async () => {
    const on = machine("- [ ] one\n- [ ] two\n")
    const tick = (rb: Rb, at: number) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = rb.view.session
        const { tree } = yield* engine.getDocument({ session })
        const key = [...tickedItemsIn(tree)][at]![0]
        yield* engine.tickItem({ session, tick: key, ticked: true })
      })
    await start(
      on,
      Effect.flatMap(open, (rb) => tick(rb, 0)),
    )
    expect(rows(on)).toEqual([":ticks"])
    await lockedly(on, () => Effect.void)
    expect(rows(on)).toEqual([":ticks"])
    await lockedly(on, (rb) => tick(rb, 1))
    expect(rows(on)).toEqual([UNSAVED])
    const after = await start(
      on,
      Effect.map(open, (rb) => ({ ticks: rb.view.ticks, resumed: rb.view.resumed })),
    )
    expect(after.ticks).toBeUndefined()
    expect(after.resumed?.unsaved).toBe(true)
  })

  it("keeps what is saved of a block a reload takes away, and tries a refused delete again after a reload", async () => {
    const on = await saved()
    await lockedly(on, (rb) =>
      Effect.gen(function* () {
        const reloads = yield* RunbookReloads
        on.database.failing.add("deleteEvent")
        yield* rb.run("deploy")
        yield* settle
        on.files[RUNBOOK] = `${FORM}\n\n${DEPLOY}`
        yield* reloads.reload(rb.view.session, "read", "watcher")
        yield* settle
        expect(rows(on)).toEqual([UNSAVED, ...EVERY].sort())
        on.database.failing.delete("deleteEvent")
        yield* rb.set("form", { region: "us-east-2" })
      }),
    )
    expect(rows(on)).toEqual([UNSAVED, "other:run"])
  })

  it("forsakes the change that finds the app can no longer encrypt", async () => {
    const on = await saved()
    let available = true
    const events = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* settle
        available = false
        yield* rb.run("deploy")
        yield* settle
        return yield* rb.close
      }),
      { cipher: { available: () => available } },
    )
    expect(rows(on)).toEqual([UNSAVED, "form:run", "form:values", "other:run"])
    expect(
      events.flatMap(({ event }) => (event._tag === "NotSavedChanged" ? [event] : [])),
    ).toEqual([
      { _tag: "NotSavedChanged", notSaved: expect.objectContaining({ unencrypted: true }) },
    ])
  })

  it("forsakes one value entered as the app stops encrypting before anything else changes or closes", async () => {
    const on = await saved()
    let available = true
    const left = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* settle
        available = false
        yield* rb.set("form", { region: "us-east-2" })
        return rows(on)
      }),
      { cipher: { available: () => available } },
    )
    expect(left).toEqual([UNSAVED, "deploy:run", "other:run"])
  })

  it("saves nothing more once the app can encrypt again, until the session is closed and opened", async () => {
    const on = await saved()
    let available = false
    const found = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        available = true
        yield* rb.run("deploy")
        yield* settle
        const during = rows(on)
        yield* rb.close
        const again = yield* open
        yield* again.run("deploy")
        yield* settle
        return { during, view: again.view, after: rows(on) }
      }),
      { cipher: { available: () => available } },
    )
    expect(found.during).toEqual([UNSAVED, "form:run", "form:values", "other:run"])
    expect(found.view.notSaved).toBeUndefined()
    expect(found.view.resumed).toMatchObject({ unsaved: true, problems: [] })
    expect(found.after).toEqual(EVERY)
  })

  /** Opens with encryption, so the saved state is read back, then loses it before `act`. */
  const lockedMidway = async (
    on: Machine,
    act: (rb: Rb) => ReturnType<Parameters<typeof lockedly>[1]>,
    before: typeof act = () => Effect.void,
  ) => {
    let available = true
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* before(rb)
        yield* settle
        available = false
        yield* act(rb)
        yield* settle
      }),
      { cipher: { available: () => available } },
    )
  }
  const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
    Effect.provideService(command, Caller, { origin: "agent" })
  const HELD = { region: "eu-west-1", token: "form-SECRET" }

  it("forsakes a form whose edit is submitted as the app stops encrypting", async () => {
    const on = await saved()
    await lockedMidway(
      on,
      (rb) => rb.run("form"),
      (rb) => rb.set("form", { region: "us-east-2" }),
    )
    expect(rows(on)).toEqual([UNSAVED, "deploy:run", "other:run"])
  })

  it.each<[string, (rb: Rb) => ReturnType<Parameters<typeof lockedly>[1]>]>([
    ["a misspelled field", (rb) => rb.set("form", { regoin: "us-east-2" })],
    ["the values it holds, from an agent", (rb) => asAgent(rb.set("form", HELD))],
    ["the values it holds, from a person", (rb) => rb.set("form", HELD)],
    [
      "a confirmation with nothing left to confirm",
      (rb) => Effect.andThen(asAgent(rb.set("form", HELD)), confirmAsAgent(rb)),
    ],
  ])("keeps what is saved of a form given %s", async (_, act) => {
    const on = await saved()
    await lockedMidway(on, act)
    expect(rows(on)).toEqual(EVERY)
  })

  it("keeps a form an agent set and confirmed while the app could encrypt, once another block runs", async () => {
    const on = await saved()
    await lockedMidway(
      on,
      (rb) => rb.run("other"),
      (rb) => Effect.andThen(asAgent(rb.set("form", { region: "us-east-2" })), confirmAsAgent(rb)),
    )
    expect(rows(on)).toContain("form:values")
    expect(rows(on)).not.toContain("other:run")
  })

  it("forgets only the form whose value changes after one that did not", async () => {
    const on = await saved()
    await lockedMidway(on, (rb) =>
      Effect.andThen(rb.set("form", HELD), rb.set("form", { region: "us-east-2" })),
    )
    expect(rows(on)).toEqual([UNSAVED, "deploy:run", "other:run"])
  })

  it("keeps what is saved through a reset of a step that shows nothing to reset", async () => {
    const on = await saved()
    await lockedly(on, (rb) => rb.reset("deploy"))
    expect(rows(on)).toEqual(EVERY)
  })

  it.each<[string, { key: string; value: string | null }]>([
    ["the output it holds", { key: "url", value: "https://one" }],
    ["an output it does not read", { key: "nope", value: "https://two" }],
    ["the removal of an output it has none of", { key: "secretToken", value: null }],
  ])("keeps what is entered in place of an output when given %s", async (_, given) => {
    const on = machine(
      `${DEPLOY}\n\n<Script id="use" command="none" env={{ URL: "{{ .outputs.deploy.url }}" }} />`,
    )
    const enter = (rb: Rb, output: { key: string; value: string | null }) =>
      Effect.flatMap(Engine, (engine) =>
        engine.enterOutputs({
          session: rb.view.session,
          block: blockId("use"),
          outputs: [{ block: blockId("deploy"), ...output }],
        }),
      )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* enter(rb, { key: "url", value: "https://one" })
      }),
    )
    await lockedMidway(on, (rb) => enter(rb, given))
    expect(rows(on)).toEqual([":overview", "use:entered"])
  })

  it("keeps what is saved of a clone when another block checks out a branch in it", async () => {
    const on = machine(
      [
        '<Branched id="repo" url="https://example.com/acme/infra.git" />',
        '<Switches id="switch" repository="repo" branch="other" />',
      ].join("\n\n"),
    )
    let available = true
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("repo")
        yield* settle
        available = false
        yield* rb.run("switch")
        yield* settle
      }),
      { cipher: { available: () => available } },
    )
    expect(rows(on)).toEqual([UNSAVED, "repo:run"])
  })

  it("counts a form's reset as somebody's change", async () => {
    const on = await saved()
    let available = true
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* settle
        available = false
        yield* rb.reset("form")
        yield* settle
      }),
      { cipher: { available: () => available } },
    )
    expect(rows(on)).toEqual([UNSAVED, "deploy:run", "other:run"])
  })

  it("counts no form that only appears once the person trusts the runbook", async () => {
    const on = await saved()
    on.files[RUNBOOK] = `${STEPS}\n\nMore words.`
    await lockedly(on, () => Effect.void)
    expect(rows(on)).toEqual(EVERY)
  })

  it("says it over a database that refuses writes too", async () => {
    const on = await saved()
    on.database.failing.add("putSession")
    const locked = await lockedly(on, (rb) => rb.run("deploy"))
    expect(
      locked.events.flatMap(({ event }) => (event._tag === "NotSavedChanged" ? [event] : [])),
    ).toEqual([])
    expect(locked.view.notSaved?.unencrypted).toBe(true)
  })

  it("keeps what is saved of a form its view fills, until somebody resets it", async () => {
    const on = machine('<Ask id="ask" question="Which?" answers={["pick"]} />')
    const fill = (rb: Rb, pick: string) => Effect.andThen(rb.set("ask", { pick }), rb.run("ask"))
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* fill(rb, "first")
      }),
    )
    expect(rows(on)).toEqual([":overview", "ask:run", "ask:values"])
    await lockedly(on, (rb) => fill(rb, "second"))
    expect(rows(on)).toEqual([":overview", "ask:run", "ask:values"])
    await lockedly(on, (rb) => Effect.andThen(fill(rb, "third"), rb.reset("ask")))
    expect(rows(on)).toEqual([UNSAVED])
  })
})

describe("a saved sign-in, in a session the app cannot encrypt", () => {
  const LOCKED = { cipher: { available: false, key: 2 } }
  const ROLES = [
    { id: "Admin", name: "Admin" },
    { id: "ReadOnly", name: "ReadOnly" },
  ]
  const provider =
    (script: Partial<ScriptedProvider> = {}) =>
    (): ScriptedProvider => ({
      ...inEnvironment(),
      targets: () => Effect.succeed(ROLES),
      select: (targets) =>
        Effect.succeed({
          ...WHO,
          targets: { ...WHO.targets, role: { id: targets["role"]!, name: targets["role"]! } },
        }),
      ...script,
    })
  const PIN_ACCOUNT =
    '<CloudLogin id="cloud" account="111" levels={{ role: { offersChange: true } }} />'
  const UNPINNED = '<CloudLogin id="cloud" />'
  const HOSTS = '<GitLogin id="git" form />'
  const TOKEN = {
    _tag: "SignIn",
    method: "token",
    fields: { token: Redacted.make("glpat-SECRET") },
    targets: { host: "github.com" },
  } as const
  const changeRole = { _tag: "ChangeTarget", level: "role" } as const
  const readOnly = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const

  type Rb = Effect.Success<typeof open>
  /** Puts a saved sign-in back once the block has settled, so only `act` can take it away. */
  const after = async (
    runbook: string,
    providers: Readonly<Record<string, () => ScriptedProvider>>,
    block: string,
    reach: (rb: Rb) => Effect.Effect<unknown, unknown, Engine | Caller>,
    act: (rb: Rb) => Effect.Effect<unknown, unknown, Engine | Caller>,
  ) => {
    const on = machine(runbook)
    const row = (session: string): EventRow => ({
      session,
      block,
      kind: "credential",
      version: SAVED_SESSION_VERSION,
      at: 0,
      runbookHash: "",
      fileHashes: {},
      payload: testCiphertext("from before", 1),
    })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* reach(rb)
        yield* settle
        on.database.put(row(rb.view.session))
        yield* act(rb)
        yield* settle
        yield* rb.close
      }),
      { ...LOCKED, providers },
    )
    const kept = on.database.events().some(({ kind }) => kind === "credential")
    const next = await start(
      on,
      Effect.map(open, (rb) => rb.view.resumed),
      { providers },
    )
    return { kept, unsaved: next?.unsaved === true }
  }
  const DELETED = { kept: false, unsaved: true }
  const KEPT = { kept: true, unsaved: false }
  // Reaching the state signed in, before the saved row was put back, goes unsaved by itself.
  const KEPT_AFTER_CHANGE = { kept: true, unsaved: true }
  const none = () => Effect.void
  const ready = (rb: Rb) => rb.until("cloud", "Ready")
  const found = (rb: Rb) => rb.until("cloud", "Found")

  it("is kept through detection, whether it finds a login or none", async () => {
    expect(await after(PIN_ACCOUNT, { cloud: provider() }, "cloud", ready, none)).toEqual(KEPT)
    expect(await after(UNPINNED, { cloud: findsNothing }, "cloud", none, none)).toEqual(KEPT)
  })

  it("is deleted by signing out", async () => {
    expect(
      await after(PIN_ACCOUNT, { cloud: provider() }, "cloud", ready, (rb) =>
        Effect.andThen(rb.act("cloud", { _tag: "SignOut" }), rb.until("cloud", "SignedOut")),
      ),
    ).toEqual(DELETED)
  })

  it("is deleted by signing out of a login that lacks what the block requires, or expired", async () => {
    const out = (rb: Rb) =>
      Effect.andThen(rb.act("cloud", { _tag: "SignOut" }), rb.until("cloud", "SignedOut"))
    const lacking = {
      cloud: provider({
        detect: () =>
          Effect.fail(new CredentialError({ kind: "requirementNotMet", message: "No scope." })),
      }),
    }
    const unmet = (rb: Rb) => rb.until("cloud", "RequirementNotMet")
    expect(await after(PIN_ACCOUNT, lacking, "cloud", unmet, out)).toEqual(DELETED)

    let reads = 0
    const expiring = {
      cloud: provider({
        env: Effect.sync(() => ({
          ...CLOUD_ENV,
          expiresAt: Option.some(
            DateTime.makeUnsafe(Date.now() + (reads++ === 0 ? 86_400_000 : 0)),
          ),
        })),
      }),
    }
    const expires = (rb: Rb) =>
      Effect.gen(function* () {
        yield* ready(rb)
        yield* rb.run("echo")
        yield* rb.until("cloud", "Expired")
      })
    const RUNS = `${PIN_ACCOUNT}\n\n<Echo id="echo" envFrom={["cloud"]} />`
    const signedOutAfter = await after(RUNS, expiring, "cloud", expires, out)
    expect(signedOutAfter).toEqual(DELETED)
  })

  it("is deleted by a confirmation and by a decline", async () => {
    const then = (tag: "Confirm" | "Decline", state: "Ready" | "SignedOut") => (rb: Rb) =>
      Effect.andThen(rb.act("cloud", { _tag: tag }), rb.until("cloud", state))
    const cloudy = { cloud: provider() }
    expect(await after(UNPINNED, cloudy, "cloud", found, then("Confirm", "Ready"))).toEqual(DELETED)
    expect(await after(UNPINNED, cloudy, "cloud", found, then("Decline", "SignedOut"))).toEqual(
      DELETED,
    )
  })

  it("is deleted by a change of target that ends signed in, and kept by one cancelled", async () => {
    const cloudy = { cloud: provider() }
    const change = (rb: Rb) =>
      Effect.andThen(rb.act("cloud", changeRole), rb.until("cloud", "ChoosingTarget"))
    expect(
      await after(PIN_ACCOUNT, cloudy, "cloud", ready, (rb) =>
        Effect.gen(function* () {
          yield* change(rb)
          yield* rb.act("cloud", readOnly)
        }),
      ),
    ).toEqual(DELETED)
    expect(
      await after(PIN_ACCOUNT, cloudy, "cloud", ready, (rb) => rb.act("cloud", readOnly)),
    ).toEqual(DELETED)
    expect(
      await after(PIN_ACCOUNT, cloudy, "cloud", ready, (rb) =>
        Effect.gen(function* () {
          yield* change(rb)
          yield* rb.act("cloud", { _tag: "Cancel" })
        }),
      ),
    ).toEqual(KEPT)
  })

  it("is kept when an action fails to list its targets and the login later refreshes", async () => {
    let refuses = false
    let reads = 0
    const cloudy = {
      cloud: provider({
        targets: () =>
          refuses
            ? Effect.fail(new CredentialError({ kind: "accessDenied", message: "Refused." }))
            : Effect.succeed(ROLES),
        env: Effect.sync(() => ({
          ...CLOUD_ENV,
          expiresAt: Option.some(DateTime.makeUnsafe(Date.now() + ++reads * 86_400_000)),
        })),
      }),
    }
    const RUNS = `${PIN_ACCOUNT}\n\n<Echo id="echo" envFrom={["cloud"]} />`
    const seen: string[] = []
    const { kept } = await after(RUNS, cloudy, "cloud", ready, (rb) =>
      Effect.gen(function* () {
        refuses = true
        seen.push((yield* rb.act("cloud", changeRole))._tag)
        const before = reads
        yield* rb.run("echo")
        yield* settle
        seen.push(reads > before ? "read again" : "not read")
      }),
    )
    expect(seen).toEqual(["ListingFailed", "read again"])
    expect(kept).toBe(true)
  })

  it("is deleted by a sign-in to a target that ends signed in, and kept by one that fails", async () => {
    const asking = (signInTo: NonNullable<ScriptedProvider["signInTo"]>) => {
      let asked = 0
      return {
        cloud: provider({
          info: {
            ...CLOUD_INFO,
            levels: CLOUD_INFO.levels.map((level) =>
              level.name === "role" ? { ...level, reach: true } : level,
            ),
          },
          detect: () => Effect.succeed(Option.some({ identity: NO_ROLE, source: "env" })),
          select: () =>
            ++asked === 1
              ? Effect.fail(
                  new CredentialError({
                    kind: "interactionRequired",
                    message: "Sign in first.",
                    interaction: { level: "role", id: "ReadOnly", name: "ReadOnly" },
                  }),
                )
              : Effect.succeed({
                  ...WHO,
                  targets: { ...WHO.targets, role: { id: "ReadOnly", name: "ReadOnly" } },
                }),
          signInTo,
        }),
      }
    }
    const asks = (rb: Rb) =>
      Effect.gen(function* () {
        yield* rb.act("cloud", { _tag: "Confirm" })
        yield* settle
        yield* rb.act("cloud", readOnly)
        yield* settle
      })
    const signs = (rb: Rb) =>
      Effect.gen(function* () {
        const answer = yield* rb.act("cloud", { _tag: "SignInTo", level: "role", id: "ReadOnly" })
        expect(answer).toEqual({ _tag: "Accepted" })
      })
    const reach = (rb: Rb) => Effect.andThen(found(rb), asks(rb))
    expect(
      await after(
        UNPINNED,
        asking(() => Stream.make({ _tag: "Waiting" })),
        "cloud",
        reach,
        signs,
      ),
    ).toEqual(DELETED)
    expect(
      await after(
        UNPINNED,
        asking(() =>
          Stream.fail(new CredentialError({ kind: "accessDenied", message: "Refused." })),
        ),
        "cloud",
        reach,
        signs,
      ),
    ).toEqual(KEPT_AFTER_CHANGE)
  })

  it("is deleted by a sign-in and a switch that end signed in, and kept by one that fails or is cancelled", async () => {
    const hosts = (signIn?: ScriptedProvider["signIn"]) => ({
      git: () => ({ ...gitForm(), ...(signIn === undefined ? {} : { signIn }) }),
    })
    const signedOut = (rb: Rb) => rb.until("git", "SignedOut")
    const signsIn = (rb: Rb) => rb.act("git", TOKEN)
    const failing = () =>
      Stream.fail(new CredentialError({ kind: "accessDenied", message: "Refused." }))
    expect(await after(HOSTS, hosts(), "git", signedOut, signsIn)).toEqual(DELETED)
    expect(await after(HOSTS, hosts(failing), "git", signedOut, signsIn)).toEqual(KEPT)
    expect(
      await after(
        HOSTS,
        hosts(() => Stream.never),
        "git",
        signedOut,
        (rb) => Effect.andThen(signsIn(rb), rb.act("git", { _tag: "Cancel" })),
      ),
    ).toEqual(KEPT)

    const signedInGit = (rb: Rb) =>
      Effect.gen(function* () {
        yield* signedOut(rb)
        yield* signsIn(rb)
        yield* rb.until("git", "Ready")
      })
    const switching = (rb: Rb) =>
      Effect.andThen(rb.act("git", { _tag: "Switch", level: "host" }), rb.until("git", "Switching"))
    expect(
      await after(HOSTS, hosts(), "git", signedInGit, (rb) =>
        Effect.gen(function* () {
          yield* switching(rb)
          yield* signsIn(rb)
        }),
      ),
    ).toEqual(DELETED)
    expect(
      await after(HOSTS, hosts(), "git", signedInGit, (rb) =>
        Effect.gen(function* () {
          yield* switching(rb)
          yield* rb.act("git", { _tag: "Cancel" })
        }),
      ),
    ).toEqual(KEPT_AFTER_CHANGE)
  })

  describe("a saved login and saved steps, when the act on them may not get to finish", () => {
    const RUNBOOK_TWO = [
      FORM,
      PINNED,
      '<CloudLogin id="other" account="111" role="Admin" />',
      DEPLOY,
    ].join("\n\n")
    const EVERY = ["cloud:credential", "deploy:run", "form:run", "form:values", "other:credential"]
    const without = (...gone: ReadonlyArray<string>) => EVERY.filter((row) => !gone.includes(row))
    const SIGNED_OUT = [":unsaved", ...without("cloud:credential")]
    const rows = (on: Machine) =>
      on.database
        .events()
        .filter(({ kind }) => kind !== "owned" && kind !== "overview")
        .map(({ block, kind }) => `${block}:${kind}`)
        .sort()
    const signingOutBy = (signOut: NonNullable<ScriptedProvider["signOut"]>) => ({
      cloud: provider({ signOut }),
      other: provider(),
    })
    const heldSignOut = () => {
      const asked = Deferred.makeUnsafe<void>()
      const answered = Deferred.makeUnsafe<void>()
      return {
        asked,
        answered,
        providers: signingOutBy(
          Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answered)),
        ),
      }
    }

    const savedEarlier = async () => {
      const on = machine(RUNBOOK_TWO)
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.until("cloud", "Ready")
          yield* rb.set("form", { region: "eu-west-1", token: "form-SECRET" })
          yield* rb.run("form")
          yield* rb.run("deploy")
          yield* settle
        }),
        { providers: { cloud: inEnvironment, other: inEnvironment } },
      )
      expect(rows(on)).toEqual(EVERY)
      return on
    }
    const lockedly = <A, E>(
      on: Machine,
      providers: Readonly<Record<string, () => ScriptedProvider>>,
      act: (rb: Rb) => Effect.Effect<A, E, Engine | RunbookReloads | Caller>,
    ) =>
      start(
        on,
        warned(
          Effect.gen(function* () {
            const rb = yield* open
            yield* rb.trust
            yield* rb.until("cloud", "Ready")
            yield* settle
            const result = yield* act(rb)
            yield* rb.close
            return result
          }),
        ),
        { cipher: { available: false }, providers },
      )
    const nextStart = (on: Machine) => {
      on.database.failing.clear()
      on.files[RUNBOOK] = RUNBOOK_TWO
      return start(
        on,
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* settle
          return {
            cloud: (yield* rb.credential("cloud")).credential?._tag,
            form: (yield* rb.form("form")).status?._tag,
            deploy: (yield* rb.task("deploy")).status?._tag,
          }
        }),
        { providers: { cloud: inSavedValues, other: inSavedValues } },
      )
    }
    const save = (rb: Rb, on: Machine, text: string) =>
      Effect.gen(function* () {
        const reloads = yield* RunbookReloads
        on.files[RUNBOOK] = text
        yield* reloads.reload(rb.view.session, "read", "watcher")
        yield* settle
      })

    it("is signed in on the next start when nobody signed out", async () => {
      const on = await savedEarlier()
      await lockedly(on, signingOutBy(Effect.void), () => Effect.void)
      expect(rows(on)).toEqual(EVERY)
      expect(await nextStart(on)).toEqual({ cloud: "Ready", form: "Done", deploy: "Done" })
    })

    it("loses the login as a sign-out starts, while the provider still signs out", async () => {
      const on = await savedEarlier()
      const held = heldSignOut()
      const { result } = await lockedly(on, held.providers, (rb) =>
        Effect.gen(function* () {
          yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
          yield* Deferred.await(held.asked)
          yield* settle
          return rows(on)
        }),
      )
      expect(result).toEqual(SIGNED_OUT)
      expect(rows(on)).toEqual(SIGNED_OUT)
      expect((await nextStart(on)).cloud).toBe("SignedOut")
    })

    it("loses the login when the session closes at once on a sign-out that is never answered", async () => {
      const on = await savedEarlier()
      const held = heldSignOut()
      await lockedly(on, held.providers, (rb) =>
        Effect.andThen(
          Effect.forkChild(rb.act("cloud", { _tag: "SignOut" })),
          Deferred.await(held.asked),
        ),
      )
      expect(rows(on)).toEqual(SIGNED_OUT)
      expect((await nextStart(on)).cloud).toBe("SignedOut")
    })

    it.each([
      [
        "starts the block over",
        RUNBOOK_TWO.replace(PINNED, '<CloudLogin id="cloud" account="222" />'),
      ],
      ["takes the block away", RUNBOOK_TWO.replace(PINNED, "")],
    ])("loses the login when a save %s during the sign-out", async (_, saved) => {
      const on = await savedEarlier()
      const held = heldSignOut()
      await lockedly(on, held.providers, (rb) =>
        Effect.gen(function* () {
          const signingOut = yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
          yield* Deferred.await(held.asked)
          yield* save(rb, on, saved)
          yield* Deferred.succeed(held.answered, undefined)
          yield* Fiber.join(signingOut)
          yield* settle
        }),
      )
      expect(rows(on)).toEqual(SIGNED_OUT)
      expect((await nextStart(on)).cloud).toBe("SignedOut")
    })

    it.each<
      [string, (rb: Rb) => Effect.Effect<unknown, unknown, Engine | Caller>, string[], object]
    >([
      [
        "a sign-out",
        (rb) => rb.act("cloud", { _tag: "SignOut" }),
        without("cloud:credential"),
        { cloud: "SignedOut", form: "Done", deploy: "Done" },
      ],
      [
        "a reset of a step with a run",
        (rb) => rb.reset("deploy"),
        without("deploy:run"),
        { cloud: "Ready", form: "Done", deploy: "Idle" },
      ],
      [
        "a reset of a submitted form",
        (rb) => rb.reset("form"),
        without("form:run", "form:values"),
        { cloud: "Ready", form: "Idle" },
      ],
    ])(
      "deletes what %s does away with, though the note that it isn't saved is refused",
      async (_, act, left, next) => {
        const on = await savedEarlier()
        const { warnings } = await lockedly(on, signingOutBy(Effect.void), (rb) =>
          Effect.gen(function* () {
            on.database.failing.add("putEvent")
            yield* act(rb)
            yield* settle
          }),
        )
        expect(rows(on)).toEqual(left)
        expect(warnings.filter((warning) => warning.includes("disk error"))).not.toEqual([])
        expect(await nextStart(on)).toMatchObject(next)
      },
    )
  })
})

describe("what a list of saved sessions shows of each", () => {
  const entitled = (title: string, body: string) =>
    `---\ntitle: ${JSON.stringify(title)}\n---\n\n${body}`
  const STEPS = `${FORM}\n\n<Run id="deploy" title="Deploy the service" command="deploy" />\n\n<Run id="other" title="Tell the team" command="deploy" />`
  const TITLED = entitled("Launch a new service", STEPS)

  const listed = (details: boolean) =>
    Effect.flatMap(Engine, (engine) =>
      Effect.map(engine.listSavedSessions(details ? { details } : {}), ({ sessions }) =>
        sessions.map(({ title, progress }) => ({
          ...(title === undefined ? {} : { title }),
          ...(progress === undefined ? {} : { progress }),
        })),
      ),
    )
  const overviews = (on: Machine) => on.database.events().filter((row) => row.kind === "overview")
  const nextStepsWritten = (on: Machine) => {
    const written: unknown[] = []
    on.database.refuseEvent((row) => {
      if (row.kind === "overview")
        written.push(JSON.parse(Option.getOrThrow(testPlaintext(row.payload))).progress.next)
      return false
    })
    return written
  }
  const progressOf = (done: number, total: number, next?: string) => ({
    done,
    total,
    cantRun: 0,
    ...(next === undefined ? {} : { next }),
  })
  const opened = Effect.gen(function* () {
    const rb = yield* open
    yield* rb.trust
    yield* settle
    return rb
  })
  const closedList = (on: Machine) => start(on, listed(true))

  it("is the runbook's title, how many steps are done, and the next one, saved with the session", async () => {
    const on = machine(TITLED)
    const atFirst = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        const before = yield* listed(false)
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        yield* rb.run("deploy")
        yield* settle
        return { before, after: yield* listed(false) }
      }),
    )
    const title = "Launch a new service"
    expect(atFirst.before).toEqual([{ title, progress: progressOf(0, 3, "form") }])
    expect(atFirst.after).toEqual([{ title, progress: progressOf(2, 3, "Tell the team") }])
    expect(overviews(on).map((row) => row.block)).toEqual([""])
    expect(inClear(on.database, "Launch")).toBe(false)
    expect(await closedList(on)).toEqual(atFirst.after)
    expect(await start(on, listed(false))).toEqual([{}])
  })

  it("counts in a part only while it is shown, never a step that can't run as done, and starts over with the session", async () => {
    const pick = [
      '<Publisher id="pick" outputs={{ show: "show" }}>',
      "```yaml",
      "- name: show",
      "  type: string",
      "  default: shown",
      "```",
      "</Publisher>",
    ].join("\n")
    const part = '<Run id="one" command="deploy" />\n\n<Run id="two" command="deploy" />'
    const on = machine(
      [
        FORM,
        pick,
        `<When of="pick" key="show" is={["shown"]} whenUnknown="hide">\n\n${part}\n\n</When>`,
        '<Run id="gone" path="gone.sh" />',
      ].join("\n\n"),
    )
    const counts = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const now = Effect.andThen(
          settle,
          Effect.map(listed(false), (sessions) => {
            const { done, total, cantRun } = sessions.find((each) => each.progress)?.progress ?? {}
            return [done, total, cantRun]
          }),
        )
        const untrusted = yield* now
        yield* rb.trust
        const atFirst = yield* now
        for (const block of ["form", "pick", "one"]) yield* rb.run(block)
        const shown = yield* now
        yield* rb.set("pick", { show: "no" })
        yield* rb.run("pick")
        const hidden = yield* now
        yield* engine.resetSession({ session: rb.view.session })
        const reset = yield* now
        return { untrusted, atFirst, shown, hidden, reset }
      }),
    )
    expect(counts).toEqual({
      untrusted: [0, 3, 1],
      atFirst: [0, 3, 1],
      shown: [3, 5, 1],
      hidden: [2, 3, 1],
      reset: [0, 3, 1],
    })
  })

  it("is written again only when it has changed", async () => {
    const on = machine(TITLED)
    const written = nextStepsWritten(on)
    await start(on, opened)
    expect(written).toEqual(["form"])
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("form", { region: "eu-west-1" })
        yield* settle
        expect(written).toEqual(["form"])
        yield* rb.run("form")
        yield* settle
        expect(written).toEqual(["form", "Deploy the service"])
      }),
    )
  })

  const CHECKED = `${FORM}\n\n<Run id="deploy" command="deploy" path="deploy.sh" />\n\n<Run id="check" command="deploy" />\n\n<Run id="other" command="deploy" />`
  const twoRunsDone = async () => {
    const on = machine(CHECKED, { "/rb/deploy.sh": "echo 1" })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("form", { region: "eu-west-1" })
        for (const block of ["form", "deploy", "check"]) yield* rb.run(block)
        yield* settle
      }),
    )
    expect(await closedList(on)).toEqual([{ progress: progressOf(3, 4, "other") }])
    return on
  }
  const untrusted = (on: Machine, ...resets: ReadonlyArray<string>) =>
    start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        expect(rb.view.trust.trusted).toBe(false)
        for (const block of resets) yield* rb.reset(block)
        yield* settle
        return (yield* listed(false))[0]?.progress
      }),
    )

  it("keeps its whole count, a sign-in's too, while the session only waits for trust again", async () => {
    const on = machine(
      `${FORM}\n\n${PINNED}\n\n<Run id="deploy" command="deploy" />\n\n<Run id="other" command="deploy" path="other.sh" />`,
      { "/rb/other.sh": "echo 1" },
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        yield* rb.until("cloud", "Ready")
        yield* rb.run("deploy")
        yield* settle
      }),
      { providers: { cloud: inEnvironment } },
    )
    const kept = [{ progress: progressOf(3, 4, "other") }]
    expect(await closedList(on)).toEqual(kept)

    const written = nextStepsWritten(on)
    on.files["/rb/other.sh"] = "echo 2"
    expect(await untrusted(on)).toEqual(progressOf(1, 4))
    expect(await closedList(on)).toEqual(kept)
    expect(written).toEqual([])
  })

  it("counts only the runs that still stand while the session waits for trust again", async () => {
    const on = await twoRunsDone()
    const written = nextStepsWritten(on)
    on.files["/rb/deploy.sh"] = "echo 2"
    expect(await untrusted(on)).toEqual(progressOf(1, 4))
    const left = [{ progress: progressOf(2, 4, "deploy") }]
    expect(await closedList(on)).toEqual(left)
    expect(written).toEqual(["deploy"])

    await start(on, opened)
    expect(await closedList(on)).toEqual(left)
    expect(written).toEqual(["deploy"])
  })

  it("has the new title and the count without the runs that are gone, of a changed runbook that nobody trusted", async () => {
    const on = machine(TITLED)
    await start(on, fillAndDeploy)
    expect(await closedList(on)).toEqual([
      { title: "Launch a new service", progress: progressOf(2, 3, "Tell the team") },
    ])
    on.files[RUNBOOK] = `${entitled("Launch two services", STEPS)}\n\nMore words.`
    await untrusted(on)
    const saved = await closedList(on)
    expect(saved).toEqual([{ title: "Launch two services", progress: progressOf(0, 3, "form") }])
    await start(on, opened)
    expect(await closedList(on)).toEqual(saved)
  })

  it("has the same for a session new to the app that a reload left waiting for trust", async () => {
    const on = machine(TITLED)
    await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* fillAndDeploy
        on.files[RUNBOOK] = `${entitled("Launch two services", STEPS)}\n\nMore words.`
        expect(yield* (yield* RunbookReloads).reload(session, "read", "reread")).toEqual({
          _tag: "Reloaded",
        })
        yield* settle
        expect((yield* engine.getSession({ session })).trust.trusted).toBe(false)
      }),
    )
    const saved = await closedList(on)
    expect(saved[0]?.title).toBe("Launch two services")
    await start(on, opened)
    expect(await closedList(on)).toEqual(saved)
  })

  it("takes a step reset while the session waits for trust off its count", async () => {
    const on = await twoRunsDone()
    on.files["/rb/deploy.sh"] = "echo 2"
    await untrusted(on, "deploy", "other")
    expect(await closedList(on)).toEqual([{ progress: progressOf(2, 4, "deploy") }])
    await untrusted(on, "check", "check")
    expect(await closedList(on)).toEqual([{ progress: progressOf(1, 4, "deploy") }])
    await untrusted(on, "form")
    const none = [{ progress: progressOf(0, 4, "form") }]
    expect(await closedList(on)).toEqual(none)
    await start(on, opened)
    expect(await closedList(on)).toEqual(none)
  })

  const hiding = (of: string, key: string, is: string, unknown = "show") =>
    `<When of="${of}" key="${key}" is={["${is}"]} whenUnknown="${unknown}">\n\n<Run id="extra" command="deploy" path="extra.sh" />\n\n<Run id="more" command="deploy" />\n\n</When>`
  const signingIn = (account: string, token = "tok-SECRET") => ({
    providers: {
      cloud: () => ({
        ...cloud(() => true)(),
        env: Effect.succeed({
          ...CLOUD_ENV,
          values: [
            { ...CLOUD_ENV.values[0]!, value: Redacted.make(token) },
            ...CLOUD_ENV.values.slice(1),
            {
              name: "account",
              value: Redacted.make(account),
              sensitive: false,
              to: ["output" as const],
              file: false,
            },
          ],
        }),
      }),
    },
  })
  const EXTRA = { "/rb/extra.sh": "echo 1" }
  const submitted = Effect.gen(function* () {
    const rb = yield* opened
    yield* rb.set("form", { region: "eu-west-1" })
    yield* rb.run("form")
    yield* settle
    return rb
  })
  const untrustedThenAgain = async (
    on: Machine,
    file: string,
    providers?: ReturnType<typeof signingIn>,
  ) => {
    on.files[file] = "echo 2"
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        expect(rb.view.trust.trusted).toBe(false)
        yield* settle
      }),
      providers,
    )
    const before = await closedList(on)
    await start(
      on,
      Effect.gen(function* () {
        yield* opened
        yield* settle
      }),
      providers,
    )
    return { before, after: await closedList(on) }
  }

  const threeDone = async (runbook: string, providers?: ReturnType<typeof signingIn>) => {
    const on = machine(runbook, EXTRA)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* submitted
        if (providers !== undefined) yield* rb.until("cloud", "Ready")
        for (const block of providers === undefined ? ["deploy", "other"] : ["deploy"])
          yield* rb.run(block)
        yield* settle
      }),
      providers,
    )
    expect(await closedList(on)).toEqual([{ progress: progressOf(3, 3) }])
    return on
  }
  const DEPLOY_ONE = `${FORM}\n\n<Run id="deploy" command="deploy" />`
  const BOTH = `${DEPLOY_ONE}\n\n<Run id="other" command="deploy" />`

  it.each(["show", "hide"])(
    "leaves a form's output deciding which steps count while the session waits for trust, whenUnknown=%s",
    async (unknown) => {
      const is = unknown === "show" ? "elsewhere" : "eu-west-1"
      const runbook = `${BOTH}\n\n${hiding("form", "region", is, unknown)}`
      if (unknown === "show") {
        const on = await threeDone(runbook)
        const kept = [{ progress: progressOf(3, 3) }]
        expect(await untrustedThenAgain(on, "/rb/extra.sh")).toEqual({ before: kept, after: kept })
        return
      }
      const on = machine(runbook, EXTRA)
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* submitted
          for (const block of ["deploy", "other", "more"]) yield* rb.run(block)
          yield* settle
        }),
      )
      const kept = [{ progress: progressOf(4, 5, "extra") }]
      expect(await closedList(on)).toEqual(kept)
      expect(await untrustedThenAgain(on, "/rb/extra.sh")).toEqual({ before: kept, after: kept })
    },
  )

  it("leaves a sign-in's output deciding which steps count while the session waits for trust", async () => {
    const providers = signingIn("111-main")
    const on = await threeDone(
      `${DEPLOY_ONE}\n\n${PINNED}\n\n${hiding("cloud", "account", "elsewhere")}`,
      providers,
    )
    const kept = [{ progress: progressOf(3, 3) }]
    expect(await untrustedThenAgain(on, "/rb/extra.sh", providers)).toEqual({
      before: kept,
      after: kept,
    })
  })

  it.each([
    ["a form's", "form", "region", "eu-west-1", undefined],
    ["a sign-in's", "cloud", "account", "111-main", signingIn("111-main")],
  ])(
    "keeps the next step's title that reads %s output while the session waits for trust",
    async (_, of, key, shown, providers) => {
      const on = machine(
        `${FORM}\n\n${providers === undefined ? "" : PINNED}\n\n<Run id="use" title="Deploy to {{ .outputs.${of}.${key} }}" command="deploy" path="extra.sh" />`,
        EXTRA,
      )
      await start(
        on,
        Effect.gen(function* () {
          const rb = yield* submitted
          if (providers !== undefined) yield* rb.until("cloud", "Ready")
          yield* settle
        }),
        providers,
      )
      const kept = await closedList(on)
      expect(kept[0]?.progress?.next).toContain(shown)
      expect(await untrustedThenAgain(on, "/rb/extra.sh", providers)).toEqual({
        before: kept,
        after: kept,
      })
      for (const row of overviews(on))
        expect(Option.getOrThrow(testPlaintext(row.payload))).not.toContain("SECRET")
    },
  )

  it("keeps a sign-in's output that repeats a source block's secret masked in the next step's title", async () => {
    const providers = signingIn("of-tok-SECRET", "env-SECRET")
    const on = machine(
      `<Run id="keys" command="deploy" outputs={["secretToken"]} />\n\n<CloudLogin id="cloud" keysFrom="keys" account="111" role="Admin" />\n\n<Run id="use" title="Deploy to {{ .outputs.cloud.account }}" command="deploy" path="extra.sh" />`,
      EXTRA,
    )
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("keys")
        yield* rb.until("cloud", "Ready")
        yield* settle
      }),
      providers,
    )
    const kept = await closedList(on)
    expect(kept[0]?.progress?.next).toContain("<redacted>")
    expect(await untrustedThenAgain(on, "/rb/extra.sh", providers)).toEqual({
      before: kept,
      after: kept,
    })
    for (const row of overviews(on))
      expect(Option.getOrThrow(testPlaintext(row.payload))).not.toContain("tok-SECRET")
  })

  it("masks a saved secret that a sign-in's output repeats, in the title it saves before trust", async () => {
    const providers = signingIn("of-tok-SECRET")
    const on = machine(
      `${PINNED}\n\n<Run id="use" title="Deploy to {{ .outputs.cloud.account }}" command="deploy" path="extra.sh" />`,
      EXTRA,
    )
    await start(
      on,
      Effect.flatMap(opened, (rb) => rb.until("cloud", "Ready")),
      providers,
    )
    on.files["/rb/extra.sh"] = "echo 2"
    await start(on, Effect.andThen(open, settle), providers)
    const [saved] = await closedList(on)
    expect(saved?.progress?.next).toStartWith("Deploy to ")
    expect(saved?.progress?.next).toContain("<redacted>")
    expect(saved?.progress?.next).not.toContain("tok-SECRET")
  })

  it("counts the steps a form reset before trust leaves unknown as they are shown once trusted", async () => {
    const on = await threeDone(`${BOTH}\n\n${hiding("form", "region", "elsewhere")}`)
    on.files["/rb/extra.sh"] = "echo 2"
    await untrusted(on, "form")
    const saved = await closedList(on)
    expect(saved).toEqual([{ progress: progressOf(2, 5, "form") }])
    await start(on, opened)
    expect(await closedList(on)).toEqual(saved)
  })

  it("counts a step marked done in instruction mode", async () => {
    const on = machine(TITLED)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.mark("deploy", true)
        yield* settle
      }),
      { settings: { instructionMode: true } },
    )
    expect(await closedList(on)).toEqual([
      { title: "Launch a new service", progress: progressOf(1, 3, "form") },
    ])
  })

  it("gives no count to an unmarked step while instruction mode is on, and counts it again once off", async () => {
    const on = machine(TITLED)
    const counts = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("other")
        yield* settle
        const done = Effect.map(listed(true), (sessions) => sessions[0]?.progress?.done)
        const turned = (instructionMode: boolean) =>
          Effect.gen(function* () {
            yield* (yield* SettingsStore).change({ instructionMode })
            yield* settle
            return yield* done
          })
        return [yield* done, yield* turned(true), yield* turned(false)]
      }),
    )
    expect(counts).toEqual([1, 0, 1])
  })

  it("has no title for a runbook that gives none or a blank one, and no progress for one with no step", async () => {
    const bare = machine(STEPS)
    await start(bare, opened)
    expect(await closedList(bare)).toEqual([{ progress: progressOf(0, 3, "form") }])

    const words = machine(entitled("Read me", "Only words."))
    await start(words, opened)
    expect(await closedList(words)).toEqual([{ title: "Read me" }])

    const nothing = machine(entitled("   ", "Only words."))
    await start(nothing, opened)
    expect(await closedList(nothing)).toEqual([{}])
    expect(overviews(nothing)).toEqual([])
  })

  it("is named by its heading where it gives no title, and follows a changed heading", async () => {
    const headed = (name: string) => `# ${name}\n\n${STEPS}`
    const on = machine(headed("Ship it"))
    await start(on, opened)
    expect(await closedList(on)).toEqual([{ title: "Ship it", progress: progressOf(0, 3, "form") }])
    on.files[RUNBOOK] = headed("Ship two")
    await untrusted(on)
    expect((await closedList(on))[0]?.title).toBe("Ship two")
  })

  it("cuts a heading's name of 201 characters to 200 and an ellipsis", async () => {
    const on = machine(`# ${"x".repeat(201)}`)
    await start(on, opened)
    expect(await closedList(on)).toEqual([{ title: `${"x".repeat(200)}\u2026` }])
  })

  it("names the next step as the window shows it, with a sensitive value masked, and follows a change of value", async () => {
    const on = machine(
      `${FORM}\n\n<Run id="use" title="Deploy to {{ .inputs.region }} with {{ .inputs.token }}" command="deploy" inputsId="form" />`,
    )
    const shown = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        const submit = (region: string) =>
          Effect.gen(function* () {
            yield* rb.set("form", { region, token: "form-SECRET" })
            yield* rb.run("form")
            yield* settle
            return (yield* listed(false))[0]?.progress?.next
          })
        return [yield* submit("eu-west-1"), yield* submit("us-east-2")]
      }),
    )
    expect(shown[0]).toStartWith("Deploy to eu-west-1 with ")
    expect(shown[1]).toStartWith("Deploy to us-east-2 with ")
    expect(shown.join()).not.toContain("form-SECRET")
    for (const row of overviews(on))
      expect(Option.getOrThrow(testPlaintext(row.payload))).not.toContain("form-SECRET")
    expect((await closedList(on))[0]?.progress?.next).toBe(shown[1])
  })

  const emoji = String.fromCodePoint(0x1f600)
  it.each([
    ["200 characters whole", "x".repeat(200), "x".repeat(200)],
    ["201 cut to 200 and an ellipsis", "x".repeat(201), `${"x".repeat(200)}\u2026`],
    [
      "a character in two halves whole or not at all",
      `${"x".repeat(199)}${emoji}`,
      `${"x".repeat(199)}\u2026`,
    ],
  ])("keeps a title of %s", async (_, written, kept) => {
    const on = machine(
      entitled(written, `<Run id="deploy" title=${JSON.stringify(written)} command="deploy" />`),
    )
    await start(on, opened)
    expect(await closedList(on)).toEqual([{ title: kept, progress: progressOf(0, 1, kept) }])
  })

  it("has neither for a session saved without them, until it is opened again, and leaves a row of a kind it doesn't know", async () => {
    const on = machine(TITLED)
    await start(on, fillAndDeploy)
    const [overview] = overviews(on)
    if (overview === undefined) throw new Error("No overview was saved.")
    await start(
      on,
      Effect.gen(function* () {
        const db = yield* SessionDatabase
        yield* db.deleteEvent(overview.session, "", "overview")
      }).pipe(Effect.provide(on.database.layer)),
    )
    on.database.put({ ...overview, kind: "somethingLater" })
    expect(await closedList(on)).toEqual([{}])

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        return rb.view.resumed
      }),
    )
    expect(resumed?.problems).toEqual([])
    expect((await closedList(on))[0]?.title).toBe("Launch a new service")
    expect(on.database.events().map((row) => row.kind)).toContain("somethingLater")
  })

  it.each([
    ["holds no overview", testCiphertext('{"progress":"most of it"}')],
    ["can't be decrypted", testCiphertext('{"title":"Elsewhere"}', 2)],
  ])(
    "leaves out one that %s, says nothing of it on resume, and writes it anew",
    async (_, payload) => {
      const on = machine(TITLED)
      await start(on, opened)
      const [overview] = overviews(on)
      if (overview === undefined) throw new Error("No overview was saved.")
      on.database.put({ ...overview, payload })
      expect(await closedList(on)).toEqual([{}])
      const resumed = await start(
        on,
        Effect.gen(function* () {
          const rb = yield* opened
          return rb.view.resumed
        }),
      )
      expect(resumed?.problems).toEqual([])
      expect((await closedList(on))[0]?.title).toBe("Launch a new service")
    },
  )

  it("is brought up to date on the next opening when a version that doesn't save it went on with the session", async () => {
    const on = machine(TITLED)
    await start(on, opened)
    const [before] = overviews(on)
    if (before === undefined) throw new Error("No overview was saved.")
    await start(on, fillAndDeploy)
    const upToDate = await closedList(on)
    on.database.put(before)
    expect(await closedList(on)).not.toEqual(upToDate)
    await start(on, opened)
    expect(await closedList(on)).toEqual(upToDate)
  })

  it("decrypts nothing for a list without details, and one row of each session for one with them", async () => {
    const on = machine(TITLED)
    await start(on, fillAndDeploy)
    await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        yield* engine.closeSession({ session: rb.view.session })
      }),
    )
    let decrypted = 0
    const cipher = { onDecrypt: () => decrypted++ }
    await start(on, listed(false), { cipher })
    expect(decrypted).toBe(0)
    const found = await start(on, listed(true), { cipher })
    expect(decrypted).toBe(found.length)
    expect(found.map(({ title }) => title)).toEqual(found.map(() => "Launch a new service"))
  })

  it("still lists the sessions when their overviews can't be read from the database", async () => {
    const on = machine(TITLED)
    await start(on, opened)
    on.database.failing.add("eventsOf")
    expect(await closedList(on)).toEqual([{}])
  })

  it("is left by a session the app can't encrypt until something changes, and written by the next that can", async () => {
    const on = machine(TITLED)
    await start(on, fillAndDeploy)
    const locked = { cipher: { available: false } }
    await start(on, opened, locked)
    expect(overviews(on)).toHaveLength(1)
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("other")
        yield* settle
        expect((yield* listed(false))[0]?.progress?.done).toBe(3)
      }),
      locked,
    )
    expect(overviews(on)).toEqual([])
    expect(await closedList(on)).toEqual([{}])
    await start(on, opened)
    expect((await closedList(on))[0]?.progress?.total).toBe(3)
  })

  it("is deleted when the app stops encrypting as it is written", async () => {
    const on = machine(entitled("Launch a new service", DEPLOY))
    let available = true
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(overviews(on)).toHaveLength(1)
        available = false
        on.files[RUNBOOK] = entitled("Launch it", DEPLOY)
        expect(yield* (yield* RunbookReloads).reload(rb.view.session, "read", "watcher")).toEqual({
          _tag: "Reloaded",
        })
        yield* settle
      }),
      { cipher: { available: () => available } },
    )
    expect(overviews(on)).toEqual([])
  })
})
