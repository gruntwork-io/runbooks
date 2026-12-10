/**
 * Closing the app and opening the same runbook again: each test starts the
 * engine more than once on one machine, whose files and sessions database
 * outlive each start, as the app's do.
 */
import { describe, expect, it } from "bun:test"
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
  Random,
  Redacted,
  Scheduler,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  CredentialError,
  CredentialErrorKind,
  defineCredential,
  defineTask,
  endWithExitCode,
  TaskCancelled,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { hashOf } from "../domain/files/generated.ts"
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
import { planOf } from "../test-utils/envSessions.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask, statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { SettingsStore } from "./settings.ts"
import {
  type BlockSummary,
  Caller,
  type EventEnvelope,
  type Forbidden,
  type LaunchResult,
  LIMITS,
  type OpenResult,
  type ReferenceState,
  type ResumeResult,
  type RunbookUnreadable,
  SessionBusy,
  SessionId,
  SessionsUnreadable,
  shownSession,
  UnknownSession,
  type SettingsChange,
} from "./protocol.ts"
import {
  MAX_SAVED_FILES_CHARS,
  MAX_SAVED_LOG_CHARS,
  MAX_SAVED_LOG_LINES,
  MAX_SESSION_AGE_MILLIS,
  SAVED_SESSION_VERSION,
  SEQUENCE_RESERVE,
  SessionStore,
} from "./sessionStore.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const line = (text: string): TaskEvent<string> => ({ _tag: "Log", stream: "stdout", line: text })

/** How many times each script that runs differently after its first run has run (`SCRIPTS`). Each test that uses one empties it. */
const laterRuns = { deployThenHang: 0, deployThenFail: 0 }

/** How many times the `counted` script has run (`SCRIPTS`). Each test that uses it empties it. */
const counted = { runs: 0 }

/** What each `<Run command>` does. */
const SCRIPTS: Readonly<Record<string, Stream.Stream<TaskEvent<string>, TaskError>>> = {
  deploy: Stream.make(
    line("deploying"),
    { _tag: "Output", key: "url", value: "https://app" },
    { _tag: "Output", key: "secretToken", value: "tok-SECRET" },
  ),
  // Declares secretToken, but gives only url.
  half: Stream.make({ _tag: "Output", key: "url", value: "https://half" }),
  noisy: Stream.fromIterable(Array.from({ length: 600 }, (_, n) => line(`line ${n}`))),
  // Five lines as long as a log line may be: 81,920 characters.
  wide: Stream.fromIterable(["a", "b", "c", "d", "e"].map((c) => line(c.repeat(16_384)))),
  hang: Stream.never,
  // Deploys, and counts the run (`counted`).
  counted: Stream.suspend(() => {
    counted.runs++
    return SCRIPTS.deploy!
  }),
  // Gives a url and a list of names, as a block whose output a field's options may come from.
  urlAndNames: Stream.make(
    { _tag: "Output", key: "url", value: "https://app" },
    { _tag: "Output", key: "names", value: '["us-east-1", "eu-west-1"]' },
  ),
  // Deploys the first time it runs, as the test counts (`laterRuns`), then runs until it is stopped.
  deployThenHang: Stream.suspend(() =>
    laterRuns.deployThenHang++ === 0 ? SCRIPTS.deploy! : Stream.never,
  ),
  // Deploys the first time it runs, then fails.
  deployThenFail: Stream.suspend(() =>
    laterRuns.deployThenFail++ === 0
      ? SCRIPTS.deploy!
      : Stream.fail(new TaskFailed({ message: "the script failed" })),
  ),
  warns: Stream.make({ _tag: "Warning", message: "one service is still starting" }),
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

/** A `<Run>` whose run gives the account its `envFrom` sign-in gave it, as its `account` output. */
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

/** What a toy `<Finds>` run finds: a count, which its schema encodes as text, and a note. */
const Found = Schema.Struct({
  count: Schema.FiniteFromString,
  note: Schema.optionalKey(Schema.String),
})

/** What each `<Finds command>` run gives. */
const FINDERS: Readonly<
  Record<string, Stream.Stream<TaskEvent<never, typeof Found.Type>, TaskError>>
> = {
  finds: Stream.make({ _tag: "Findings", findings: { count: 2 } }),
  findsThenFails: Stream.concat(
    Stream.make({ _tag: "Findings", findings: { count: 3 } } as const),
    Stream.fail(new TaskFailed({ message: "a tool is missing" })),
  ),
}

/** A check that broke, which says nothing of what a run left. */
class CheckBroke extends Error {}

/**
 * The check of a `<Checked>` whose `url` ends in `slow.git`: it answers
 * that the folder is gone once `release` is done, then does `answered`.
 * Each test that uses it makes both anew.
 */
const slowCheck = {
  release: Deferred.makeUnsafe<void>(),
  answered: Deferred.makeUnsafe<void>(),
}

/** The `url` of each `<Checked>` whose check started, in order. Each test that counts them empties it. */
const checksAsked: string[] = []

/**
 * A `<Clone>` whose run makes its repository's folder and gives it as
 * `path`, and which checks a resumed run (`TaskBlock.checkResumed`): the
 * folder gone from the machine's files is gone. The check of one whose
 * `url` ends in `broken.git` dies, and of one in `thrown.git` throws as it
 * is asked, before it makes an effect. Each other check says it started
 * (`checksAsked`).
 */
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

/** The repository each `<Branched>` check was given, in order. */
const branchesChecked: Array<Option.Option<string>> = []

/**
 * A `<Checked>` whose run says it checked out `release/1.2`, and whose
 * check of a resumed run notes the branch it was given (`branchesChecked`).
 */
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

/**
 * The toy registry, `<Run>` running `SCRIPTS`, `<Wrap>`, a `<Run>` whose
 * run finishes the session (`TaskBlock.finishesSession`), `<Finds>`, a
 * `<Run>` whose runs find a count (`FINDERS`), and `<Checked>`, a
 * `<Clone>` that checks a resumed run (`checked`), and `<Plans>`, a `<Run>`
 * that leaves a plan in `$RUNBOOK_PLAN_DIR` for each unit in `args`, each
 * creating 500 resources when its command is `big`, else one, and then
 * fails when its command is `fails`. An output whose key starts with
 * `secret` is sensitive.
 */
const REGISTRY = {
  ...TOY_REGISTRY,
  Checked: checked,
  Branched: branched,
  /** A `<Clone>` whose repository the Files panel doesn't list (`TaskBlock.listsRepository`). */
  Unlisted: defineTask({ ...TOY_REGISTRY.Clone, name: "Unlisted", listsRepository: () => false }),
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
  /** A sign-in that stands for something outside the session, as GitAuth and AzureAuth's do (`outsideState`). */
  Outside: defineCredential({ ...TOY_REGISTRY.CloudLogin, name: "Outside", outsideState: true }),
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
            yield* fs.writeFile(`${at}/tfplan.json`, planOf(unit, p.command === "big" ? 500 : 1))
          }
          if (p.command === "fails")
            return yield* new TaskFailed({ message: "The script exited 1." })
        }).pipe(Effect.mapError(() => new TaskFailed({ message: "The plan was not written." }))),
      ),
  }),
}

/** The registry of a later Runbooks, whose `<Finds>` no longer finds anything. */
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

/** A machine's files and sessions database, which outlive each start of the app. */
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

/**
 * One start of the app on `on`: an engine for `program`, closed, with every
 * session, when it ends. With `testClock`, time moves only when the test
 * moves it.
 */
const start = <A, E>(
  on: Machine,
  program: Effect.Effect<A, E, Engine | Caller | SettingsStore>,
  {
    cipher = {},
    testClock = false,
    settings = {},
    providers = {},
    calls = [],
    registry = REGISTRY,
    trash,
  }: {
    cipher?: TestCipherOptions
    testClock?: boolean
    /** Each credential provider's script, by name. */
    providers?: Readonly<Record<string, () => ScriptedProvider>>
    /** Where every provider call is noted. */
    calls?: ProviderCall[]
    /** The blocks this start of the app has: `REGISTRY` unless a test gives a later one. */
    registry?: typeof REGISTRY
    /** The system's trash, as the app has one; none deletes a folder, as in the CLI. */
    trash?: Layer.Layer<Trash>
    /** The settings as a person set them: none, unless given. */
    settings?: SettingsChange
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
          processEnvironment: {},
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
    ),
  )

/** Opens the runbook, and gives the view it opened with and the commands a test sends it. */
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
    /** Marks the block done, or takes the mark off, as a person does in instruction mode (`MarkDone`). */
    mark: (block: string, done: boolean) => engine.markDone({ ...target(block), done }),
    /** Enters a value in place of a part of a field's template, as a person does by replacing a chip (`SetValues.parts`). */
    enterPart: (block: string, field: string, key: string, value: string) =>
      engine.setValues({ ...target(block), values: {}, parts: { [field]: [{ key, value }] } }),
    act: (block: string, action: CredentialAction) =>
      engine.actOnCredential({ ...target(block), action }),
    /** The block's credential state once it moves to `tag`. */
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
    /** The view of a block the test made a task, with up to 1,000 lines of its log. */
    task: (block: string) =>
      Effect.map(engine.getBlock({ ...target(block), logLimit: 1_000 }), asTask),
    /** The view of a block the test made a form. */
    form: (block: string) => Effect.map(engine.getBlock(target(block)), asForm),
    /** The view of a block the test made a credential block. */
    credential: (block: string) => Effect.map(engine.getBlock(target(block)), asCredential),
    /** The status of a block the test made a form, task or credential block. */
    status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
    /** Closes the session, and gives every event it logged. */
    close: Effect.andThen(
      engine.closeSession({ session }),
      Effect.map(Fiber.join(recording), (events): ReadonlyArray<EventEnvelope> => events),
    ),
  }
})

/** Trusts the session, fills in and submits the form, and runs `deploy`. */
const fillAndDeploy = Effect.gen(function* () {
  const rb = yield* open
  yield* rb.trust
  yield* rb.set("form", { region: "eu-west-1", token: "form-SECRET" })
  yield* rb.run("form")
  yield* rb.run("deploy")
  return rb.view.session
})

/** Each field's value as a client sees it. */
const valuesOf = (
  fields: ReadonlyArray<{ readonly name: string; readonly value?: unknown }> = [],
) => Object.fromEntries(fields.map((field) => [field.name, field.value]))

const UNTRUSTED = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] } as const

/** Whether `text` shows in any saved payload as it lies in the database. */
const inClear = (database: MemorySessionDatabase, text: string) =>
  database.events().some((row) => new TextDecoder("latin1").decode(row.payload).includes(text))

/** What `program` gives, and each warning it logged. */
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
  it("finds the values, runs and trust a person left, with no secret in clear on disk", async () => {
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
    // The log alone tells a client what the resumed session holds.
    const deployEvents = resumed.events.flatMap(({ event }) =>
      "block" in event && event.block === "deploy" ? [event._tag] : [],
    )
    expect(deployEvents).toEqual(
      expect.arrayContaining(["LogLines", "OutputsPublished", "BlockStatusChanged"]),
    )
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
        const engine = yield* Engine
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("form")
        // A second block of the form's id: misconfigured, and not the block the id names.
        on.files[RUNBOOK] = [formOf("region"), formOf("zone"), DEPLOY].join("\n\n")
        expect(yield* engine.reloadRunbook(rb.view.session, "read")).toEqual({ _tag: "Reloaded" })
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
        // Run, so what its url comes to is known, and no secret.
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
    // A `<Run>` whose command is its script, so its view shows what a run started now gets.
    const registry = {
      ...REGISTRY,
      Run: defineTask({
        ...run,
        scripts: (p) =>
          p.command === undefined ? [] : [{ _tag: "Prop", prop: "command" } as const],
        scriptLanguage: () => "bash",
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
            // deploy has not run: what its url comes to, a secret or not, is not known yet.
            Out: [{ key: "outputs.deploy.url", value: OVER_WAITING }],
          },
        })
        // Submitted, so a run reads what the person entered.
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
    // A run of `use` gets both as secrets.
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
    // The saved session keeps them, as it keeps a sensitive field's value: encrypted.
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
        // Once deploy runs and its url is no secret, neither is what was typed in its place.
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
        // It runs, and gives no secretToken: Key's default, and what reads it, fail.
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
    // The author takes `where`'s answers away: a display block now.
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
    // Saved again as this version holds it: no run is offered a second time.
    expect(on.database.events().map(({ block, kind, version }) => [block, kind, version])).toEqual([
      ["form", "values", SAVED_SESSION_VERSION],
    ])
  })

  it("says an older version saved the runs of a session saved before log lines had a time, not that they could not be decrypted", async () => {
    const on = machine(FORM_AND_DEPLOY)
    await start(on, fillAndDeploy)
    // As Runbooks saved a run before each log line took `at`: version 1.
    let untimed = 0
    for (const row of on.database.events()) {
      if (row.kind !== "run") continue
      const json = Option.getOrThrow(testPlaintext(row.payload))
      const without = json.replace(/,"at":"[^"]*"/g, "")
      if (without !== json) untimed++
      on.database.put({ ...row, version: 1, payload: testCiphertext(without) })
    }
    // The deploy's, which logged a line; the form's submit logged none.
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
    expect(on.database.events()).toEqual([])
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
    // A resumed run is a run of its own: its log names it.
    expect(resumed.wide).toEqual({
      run: expect.any(String),
      offset: 1,
      total: 5,
      lines: ["b", "c", "d", "e"].map((c) => ({
        stream: "stdout",
        text: c.repeat(16_384),
        at: expect.anything(),
      })),
    })
  })

  it("brings back a run the app closed on as cancelled, and one it stopped on without closing as failed", async () => {
    const on = machine('<Run id="hang" command="hang" />')
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.start("hang")
      }),
    )
    const statusNow = Effect.flatMap(open, (rb) => rb.status("hang"))
    expect(await start(on, statusNow)).toEqual({
      _tag: "Failed",
      error: new TaskCancelled({}),
    })

    const [saved] = on.database.events()
    if (saved === undefined) throw new Error("The run was not saved.")
    on.database.put({ ...saved, payload: testCiphertext('{"_tag":"Running"}') })
    expect(await start(on, statusNow)).toEqual({
      _tag: "Failed",
      error: new TaskFailed({ message: "Runbooks stopped before the run ended." }),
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

    // As a block whose schema changed since would find it: a count its schema does not decode.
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
    // As a Runbooks with a lower limit, or another encoding of the count, saved them.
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

    // A later Runbooks whose block finds nothing brings back the run, without what it found.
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
    // Each path once, with its latest change, in the order the run first touched it.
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
    // The run listed its first LIMITS.maxRunFiles; the session keeps the first
    // of those whose paths fit, which a resumed session lists.
    const listed = before[2]?.files ?? []
    expect(listed).toHaveLength(LIMITS.maxRunFiles)
    const kept = many?.files ?? []
    // Each as saved: its JSON and a comma.
    const saved = (file: unknown) => JSON.stringify(file).length + 1
    const chars = kept.reduce((total, file) => total + saved(file), 0)
    expect(chars).toBeLessThanOrEqual(MAX_SAVED_FILES_CHARS)
    expect(chars + saved(listed[kept.length])).toBeGreaterThan(MAX_SAVED_FILES_CHARS)
    expect(kept).toEqual(listed.slice(0, kept.length))
    expect(many?.filesTruncated).toBe(true)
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
    /** Writes `text` at `path` in the generated folder, as a run would between two starts. */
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
        // The read that finds it gone forgets it.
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
    // The fewer files a saved review names, the longer encrypting it takes:
    // saves that overlapped would end with an earlier, smaller one.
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
    // The more files a saved review names, the longer encrypting it takes:
    // a review saving as the read forgets would end last, naming the file gone.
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

  // A GitPullRequest's empty Base Branch is the branch its clone checked out,
  // as in today's app, resumed too.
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
    // The check runs in a fiber of its own once the session opens: polled each millisecond, for five seconds.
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

    // Typed, never submitted: the reader gets the field as it starts, empty, which it waits on.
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

    // Submitted: the form comes back done, and the reader gets the value as it is.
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

    // Submitted, then reset: the reader gets the value as it is.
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
        // Each open has chosen what to resume when it saves the session's row: both wait there.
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
          // As if the app stopped before it saved the close.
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
        // Refused again, for the same reason: nothing more to say.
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
        // The close stops the run, and saving it as cancelled fails.
        on.database.failing.add("putEvent")
        return yield* rb.close
      }),
    )
    expect(events.at(-1)?.event._tag).toBe("SessionClosed")
    expect(events.filter(({ event }) => event._tag === "NotSavedChanged")).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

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

/** A cloud provider that finds `identity` in what `finds` accepts, and gives `CLOUD_ENV`. */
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

/** Finds the login in the environment, as on the first start. */
const inEnvironment = cloud((source) => source.kind === "env")
/** Finds the login only in the values the block's own `env` gave before, each as secret as `env` said. */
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

/** A login at account 111 that has no role, as an IAM user has none, which its provider refuses to list one for. */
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

/** Opens the runbook, trusts it, and waits for `cloud` to be Ready. */
const signedIn = Effect.gen(function* () {
  const rb = yield* open
  yield* rb.trust
  return yield* rb.until("cloud", "Ready")
})

/** Each detection source `cloud`'s provider was asked to look in, by kind. */
const detectedIn = (calls: ReadonlyArray<ProviderCall>) =>
  calls.flatMap(({ block, method, args }) =>
    block === "cloud" && method === "detect"
      ? [(args[0] as ReadonlyArray<ResolvedSource>).map((source) => source.kind)]
      : [],
  )

const decodeId = Schema.decodeSync(SessionId)
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** A random source that always gives 0: every name candidate is `agile-acorn`, then numbered. */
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

  // So the plan, the log, the files and the findings leave a saved run room for its outputs.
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
    expect(first.renamed).toEqual({ _tag: "Renamed", name: "prod-deploy" })
    expect(first.again).toEqual({ _tag: "Renamed", name: "prod-deploy" })
    expect(first.summary.map(({ name }) => name)).toEqual(["prod-deploy"])
    expect(first.view.name).toBe("prod-deploy")
    expect(
      first.events.flatMap(({ event }) => (event._tag === "SessionRenamed" ? [event.name] : [])),
    ).toEqual(["prod-deploy"])
    expect(on.database.sessions().map(({ name }) => name)).toEqual(["prod-deploy"])

    const again = await start(
      on,
      Effect.map(open, (rb) => rb.view.name),
    )
    expect(again).toBe("prod-deploy")
  })

  it("refuses a name a session may not have, one another open or saved session has, and an agent's rename", async () => {
    const on = machine(FORM)
    await putSession(on, savedRow("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70", "calm-cedar"))
    const found = await start(
      on,
      Effect.gen(function* () {
        const a = yield* open
        // The runbook's session is open, so it opens a second.
        const b = yield* open
        const { session } = b.view
        return {
          empty: yield* rename(session, ""),
          spaced: yield* rename(session, "Prod Deploy"),
          long: yield* rename(session, "a".repeat(64)),
          open: yield* rename(session, a.view.name),
          saved: yield* rename(session, "calm-cedar"),
          agent: yield* Effect.flip(
            rename(session, "agent-pick").pipe(Effect.provideService(Caller, { origin: "agent" })),
          ),
          unknown: yield* Effect.flip(rename(Schema.decodeSync(SessionId)("nope"), "fine")),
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
    expect(found.agent).toMatchObject({
      _tag: "Forbidden",
      command: "RenameSession",
      reason: "personOnly",
    })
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
    expect(found).toEqual({ a: "agile-acorn", b: "agile-acorn-2", renamed: { _tag: "NameTaken" } })
  })

  it("is one no open, opening or saved session has, ending with the session's id", async () => {
    const on = machine(FORM)
    await putSession(on, savedRow("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70", "agile-acorn-3"))
    const names = await start(
      on,
      Effect.gen(function* () {
        const first = (yield* open).view.name
        // Two opening at once: the first waits in its first save, its name chosen.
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
        // Every numbered name saved: the last candidate holds the id.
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
    expect(names.first).toBe("agile-acorn")
    expect(names.opening).toEqual(["agile-acorn-2", "agile-acorn-4"])
    expect(names.last.name).toBe(`agile-acorn-${names.last.session}`)
  })
})

/** A saved session that is not open. */
const savedSession = Effect.gen(function* () {
  const { session } = (yield* open).view
  yield* Effect.flatMap(Engine, (engine) => engine.closeSession({ session }))
  return session
})

describe("the saved sessions", () => {
  const engineDo = <A, E>(use: (engine: Engine["Service"]) => Effect.Effect<A, E, Caller>) =>
    Effect.flatMap(Engine, use)
  const list = engineDo((engine) => engine.listSavedSessions())
  const opens = engineDo((engine) => engine.listSessions)
  const FINISHING = `${FORM}\n\n<Wrap id="done" />`

  it("lists every runbook's, the most recently used first, saying which is open, finished, or has no runbook", async () => {
    const on = machine(FINISHING)
    // Saved before any session claims a name, as a person's earlier session is: the engine then
    // draws no name it has, where one saved after could match the first session's draw.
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
    const found = await start(
      on,
      Effect.gen(function* () {
        const second = (yield* open).view
        // A rename the database refuses: the list names the open session as it is named now.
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
      found.listed.sessions.map(
        ({ session, name, open: isOpen, runbookFound, finishedAt, path }) => ({
          session,
          name,
          open: isOpen,
          runbookFound,
          finished: finishedAt !== undefined,
          path,
        }),
      ),
    ).toEqual([
      {
        session: found.second.session,
        name: "steady-heron",
        open: true,
        runbookFound: true,
        finished: false,
        path: RUNBOOK,
      },
      {
        session: first.session,
        name: first.name,
        open: false,
        runbookFound: true,
        finished: true,
        path: RUNBOOK,
      },
      {
        session: "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70",
        name: "calm-cedar",
        open: false,
        runbookFound: false,
        finished: false,
        path: "/rb/other/runbook.mdx",
      },
    ])
  })

  it("resumes a finished one in place of the open session, which closes and stays saved, and it stays finished", async () => {
    const on = machine(FINISHING)
    const first = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        yield* rb.run("done")
        return rb.view
      }),
    )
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
    // Opening the runbook again resumes the session started after the finish, not the finished one.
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
            engine.resumeSession({ session: a.session, replacing: decodeId("nope") }),
          ),
        )
        return { a, again, self, unknown, unknownReplaced, open: yield* opens }
      }),
    )
    expect(found.again._tag === "Opened" && found.again.session.session).toBe(found.a.session)
    expect(found.self._tag === "Opened" && found.self.session.session).toBe(found.a.session)
    expect(found.unknown).toMatchObject({ _tag: "UnknownSession" })
    expect(found.unknownReplaced).toMatchObject({ _tag: "UnknownSession", session: "nope" })
    expect(found.open.map(({ session }) => session)).toEqual([found.a.session])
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

  it("starts the open session's runbook over in a new session, in its place, keeping the old one saved", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("form", { region: "eu-west-1" })
        const reset = yield* engineDo((engine) => engine.resetSession({ session: rb.view.session }))
        if (reset._tag !== "Opened") throw new Error("not opened")
        const form = yield* engineDo((engine) =>
          engine.getBlock({ session: reset.session.session, block: blockId("form"), logLimit: 10 }),
        )
        return { old: rb.view, fresh: reset.session, form, open: yield* opens }
      }),
    )
    expect(found.fresh.session).not.toBe(found.old.session)
    expect(found.fresh.name).not.toBe(found.old.name)
    expect(found.fresh.trust.trusted).toBe(false)
    expect(found.fresh.resumed).toBeUndefined()
    expect(valuesOf(asForm(found.form).fields).region).toBeUndefined()
    expect(found.open.map(({ session }) => session)).toEqual([found.fresh.session])
    expect(
      on.database
        .sessions()
        .map(({ id }) => id)
        .sort(),
    ).toEqual([found.old.session, found.fresh.session].sort())
    const next = await start(
      on,
      Effect.map(open, (rb) => rb.view.session),
    )
    expect(next).toBe(found.fresh.session)
  })

  it("leaves a session that closed and opened again while a reset of it started over to the one that opened", async () => {
    const on = machine(FORM)
    const found = await start(
      on,
      Effect.gen(function* () {
        const old = (yield* open).view.session
        // The reset waits in its new session's first save.
        const held = makeHold()
        on.database.holding.set("putSession", held)
        const resetting = yield* Effect.forkChild(
          engineDo((engine) => engine.resetSession({ session: old })),
        )
        yield* Deferred.await(held.reached)
        on.database.holding.delete("putSession")
        // Meanwhile the old one closes, and the window opens it again.
        yield* engineDo((engine) => engine.closeSession({ session: old }))
        const again = yield* engineDo((engine) => engine.resumeSession({ session: old }))
        // The reset will not close the one that opened, so another window may open it too.
        const andAgain = yield* engineDo((engine) => engine.resumeSession({ session: old }))
        yield* Deferred.succeed(held.release, undefined)
        const reset = yield* Fiber.join(resetting)
        return {
          old,
          again: again._tag,
          andAgain: andAgain._tag,
          reset: reset._tag === "Opened" ? reset.session.session : reset._tag,
          open: (yield* opens).map(({ session }): string => session),
          // The reset closed the old Session, and left its id to the one open now.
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
        /** Starts a reset of `old` that waits in its new session's first save. */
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
        // Meanwhile the old one closes, the window opens it again, and resets that.
        yield* engineDo((engine) => engine.closeSession({ session: old }))
        yield* engineDo((engine) => engine.resumeSession({ session: old }))
        const second = yield* held
        // The first reset ends while the second replaces the session: the second still has it.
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

  /** What replaces the open session `shown`: a reset of it, or a switch to the saved session `target`. */
  const replacements: Record<
    "reset" | "switch",
    (
      shown: SessionId,
      target: SessionId,
    ) => Effect.Effect<
      ResumeResult,
      UnknownSession | SessionBusy | RunbookUnreadable | Forbidden | SessionsUnreadable,
      Engine | Caller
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
          // Two saved sessions to switch to, and the one the window shows.
          const a = (yield* open).view.session
          const b = (yield* open).view.session
          const shown = (yield* open).view.session
          yield* engineDo((engine) => engine.closeSession({ session: a }))
          yield* engineDo((engine) => engine.closeSession({ session: b }))
          // The first waits in its new session's first save, and the second comes meanwhile,
          // as a double click's does.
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
        // The close waits in its last save.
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
          // Interrupted while it waits in its new session's first save.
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

  for (const kind of ["reset", "switch"] as const)
    it(`lets a session be replaced once a ${kind} of it died reading the runbook`, async () => {
      const on = machine(FORM)
      // The runbook's read throws while `broken`, as a file system with a bug would.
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

  /** `on`, its database's `call` dying while `dies()` says so, as a database with a bug would. */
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
        // Open, so the open sent next starts a new session, offered `agile-acorn` first.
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
        // The app quits while the reset waits in its new session's first save.
        const held = makeHold()
        on.database.holding.set("putSession", held)
        yield* Effect.forkChild(engineDo((engine) => engine.resetSession({ session: shown })))
        yield* Deferred.await(held.reached)
        on.database.holding.delete("putSession")
      }),
    )
    expect(logged.at(-1)).toBe("SessionClosed")
  })

  // The first reset runs to its end before the second checks, so the second
  // finds the session closed, as it did before a reset held the session it
  // replaces. This pins only that `withReplaced` takes the entry in the step
  // that checks it: with a yield between, both resets get through. The
  // held-save tests above ("refuses a reset of a session a reset is
  // replacing", and the rest of that loop) reproduce the race the
  // `Replacing` entry closes.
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

  /** What starts a new session of the runbook while `shown` is open: a reset of it, or another open of the runbook. */
  const starts: Record<
    "reset" | "open",
    (
      shown: SessionId,
    ) => Effect.Effect<
      OpenResult,
      UnknownSession | SessionBusy | RunbookUnreadable | Forbidden,
      Engine | Caller
    >
  > = {
    reset: (shown) => engineDo((engine) => engine.resetSession({ session: shown })),
    open: () => engineDo((engine) => engine.openSession({ path: RUNBOOK })),
  }

  /**
   * Opens the runbook as `shown`, then has a `first` start a new session,
   * which waits in its first saved event: its row is saved, so it is the
   * runbook's latest session, and it is not open yet. Meanwhile sends
   * `second` for that new session. Gives what each answered, and the
   * sessions open once both are done.
   */
  const whileStarting = <A>(
    on: Machine,
    first: "reset" | "open",
    second: (fresh: SessionId) => Effect.Effect<A, never, Engine | Caller>,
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
          // A saved session to switch to, another window's session, and the one being replaced.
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
    // The state goes only after the working folder: the session is kept whole.
    expect(on.files[`/state/${row.id}/cloud/token`]).toBe("tok-SECRET")
  })

  it("fails with SessionsUnreadable, saying why, when the database can't list or find saved sessions, and deletes nothing", async () => {
    const on = machine(FORM)
    const row = await leftAlone(on)
    const id = decodeId(row.id)
    /** What the command's caller is told: its error, or its answer. */
    const told = <A, E>(command: Effect.Effect<A, E, Engine | Caller>) =>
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
    // Each is the protocol's typed error, never none or a defect: the store's
    // sentence in it is sessionStore.test.ts's.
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

  it("refuses an agent each command on saved sessions", async () => {
    const on = machine(FORM)
    const row = await leftAlone(on)
    const id = decodeId(row.id)
    const refused = await start(
      on,
      Effect.all([
        Effect.flip(list),
        Effect.flip(engineDo((engine) => engine.resumeSession({ session: id }))),
        Effect.flip(engineDo((engine) => engine.resetSession({ session: id }))),
        Effect.flip(engineDo((engine) => engine.deleteSavedSession({ session: id }))),
        Effect.flip(engineDo((engine) => engine.launchRunbook({}))),
        Effect.flip(engineDo((engine) => engine.launchRunbook({ path: RUNBOOK }))),
      ]).pipe(Effect.provideService(Caller, { origin: "agent" })),
    )
    expect(refused.map((error) => error._tag === "Forbidden" && error.command)).toEqual([
      "ListSavedSessions",
      "ResumeSession",
      "ResetSession",
      "DeleteSavedSession",
      "LaunchRunbook",
      "LaunchRunbook",
    ])
    expect(on.database.sessions().map((saved) => saved.id)).toEqual([row.id])
  })
})

/**
 * A scheduler that interrupts the first fiber it runs at that fiber's
 * `step`th step, wherever the step falls: the fiber yields there, and the
 * interrupt, in a microtask, finds it waiting, before the step runs.
 */
class InterruptAt extends Scheduler.MixedScheduler {
  private readonly step: number
  private fiber: Fiber.Fiber<unknown, unknown> | undefined
  private steps = 0
  /** Whether the fiber got to its `step`th step, and so was interrupted there. */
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

  /**
   * On a new start of the app each time, prepares with `setUp`, then sends
   * `command` interrupted at its first step, then its second, and so on
   * until one ends before its step: gives what `after` finds each time.
   */
  const atEachStep = async <P>(
    setUp: Effect.Effect<P, unknown, Engine | Caller>,
    command: (prepared: P) => Effect.Effect<unknown, unknown, Engine | Caller>,
    after: (prepared: P, on: Machine) => Effect.Effect<string, unknown, Engine | Caller>,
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

  /** That every answer `found` is one of `answers`, and each of `answers` is found. */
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
    // With `alwaysFirst` each new session is offered `agile-acorn` first.
    const found = await atEachStep(
      Effect.gen(function* () {
        // Open, so the open sent next starts a new session rather than resume it.
        const { session } = (yield* open).view
        yield* engineDo((engine) => engine.renameSession({ session, name: "first-one" }))
        return session
      }),
      () => engineDo((engine) => engine.openSession({ path: RUNBOOK })),
      (first, on) =>
        Effect.gen(function* () {
          const named = (yield* engineDo((engine) => engine.listSessions))
            .map(({ name }) => name)
            .concat(on.database.sessions().map(({ name }) => name))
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
  /** The session a launch opened, or what it answered instead. */
  const sessionOf = (result: LaunchResult) =>
    result._tag === "Opened" ? result.session.session : result._tag
  /** The view of the session a launch opened: any other answer fails the test. */
  const launched = (payload: Parameters<Engine["Service"]["launchRunbook"]>[0]) =>
    Effect.flatMap(launch(payload), (result) =>
      result._tag === "Opened"
        ? Effect.succeed(result.session)
        : Effect.die(new Error(`The launch answered ${result._tag}.`)),
    )
  /** Each saved session's folder, by id. */
  const foldersOf = (on: Machine) =>
    Object.fromEntries(
      on.database.sessions().map(({ id, launchedFrom }) => [id, Option.getOrNull(launchedFrom)]),
    )
  /**
   * `on`, whose next look for the runbook (`exists`) waits for `hold`'s
   * release, once it says it reached it.
   */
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
  /** `program`, and every warning it logged. */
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
          // Open already: its view, no other session.
          again: sessionOf(yield* launch({ launchedFrom: "/work/infra" })),
          // The dock, a shortcut, the home folder: the last used of all.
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

  it("records the folder each launch opens a runbook from, kept when one opens it from none, and taken over by a reset", async () => {
    const on = machine(FORM)
    const first = await start(
      on,
      Effect.map(launched({ path: RUNBOOK, launchedFrom: "/work/infra" }), (view) => view.session),
    )
    // File > Open, or an agent: no folder, so the session keeps its own.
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
    // The reset's session is the one used last, so a launch there resumes it.
    expect(await start(on, Effect.map(launch({ launchedFrom: "/work/app" }), sessionOf))).toBe(
      found.reset,
    )
  })

  /** The sessions open, in the order listed, as `[session, runbook]`. */
  const listed = Effect.map(
    Effect.flatMap(Engine, (engine) => engine.listSessions),
    (sessions) => sessions.map(({ session, path }) => [session, path] as const),
  )
  /** What the session's form holds for `region`. */
  const regionOf = (session: SessionId) =>
    Effect.map(
      Effect.flatMap(Engine, (engine) =>
        engine.getBlock({ session, block: blockId("form"), logLimit: 10 }),
      ),
      (form) => valuesOf(asForm(form).fields).region,
    )
  /** Sets the session's form `region`. */
  const setRegion = (session: SessionId, region: string) =>
    Effect.flatMap(Engine, (engine) =>
      engine.setValues({ session, block: blockId("form"), values: { region } }),
    )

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
        // The same source, cloned again.
        const again = (yield* launched({ path: CLONE_B, remote: SOURCE })).session
        // Another source, in a clone of the same text.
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
        // A block added while the session is open.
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
        // Written back as it was: the session that read it then is the one.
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
    // The repository moved on between the clones: the second holds a block more.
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
        // The close waits in its last save.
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
        // An agent opens the runbook, resuming that one.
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
    expect(found.previous).toBe(on.database.sessions().find(({ id }) => id === finished)?.name)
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
        // The reset waits to save its new session's row: the folder's last session is the one it replaces.
        const savingRow = makeHold()
        const savingEvent = makeHold()
        on.database.holding.set("putSession", savingRow)
        const resetting = yield* Effect.forkChild(engine.resetSession({ session: shown }))
        yield* Deferred.await(savingRow.reached)
        on.database.holding.delete("putSession")
        const whileReplaced = sessionOf(yield* launch({ launchedFrom: "/work/infra" }))
        // Then in its first saved event: its row is saved, so it is the folder's last session.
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
        // Found, and then its saved state can't be read.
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
    // Nothing opened or changed: a launch once the database answers resumes it.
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
    // Nothing of the finished session comes back: not its trust, values or runs.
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
})

/** A git login at `github.com`, whose form asks its host, as a sign-in of GitAuth's does. */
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
/**
 * A git provider that lists `GIT_HOSTS` at its host level, signs a token in at the host chosen,
 * and finds that login again in the values its `env` gave, as a resumed session asks.
 */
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
    // It was resumed: found again in its saved values, not signed in again.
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
    // What is saved, whenever it was.
    const savedLogin = () =>
      on.database
        .events()
        .filter(({ kind }) => kind === "credential")
        .map(({ at: _at, ...event }) => event)
    const saved = savedLogin()
    expect(saved).toHaveLength(1)
    // Closed with the form open: the sign-in it had is neither saved over nor dropped.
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

  it("leaves the saved login as it was through a switch whose sign-in names no host, is not taken, or fails: nothing is dropped, and the session resumes Ready", async () => {
    const on = machine('<GitLogin id="git" form />')
    /** The form's provider, whose sign-in at the host chosen ends as its token says. */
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
          // A login that expires within the five minutes the block won't use one for.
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
    // What is saved, whenever it was.
    const savedLogin = () =>
      on.database
        .events()
        .filter(({ kind }) => kind === "credential")
        .map(({ at: _at, ...event }) => event)
    /** The form once it says the last sign-in did not switch, for `kind`. */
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
        // No host: refused, the form as it was.
        expect(yield* rb.act("git", at("glpat-ONE"))).toMatchObject({ _tag: "NotOffered" })
        // A login the provider takes and the block won't use, and a provider that fails.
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

  /** The kinds of failure that leave a login's check unmade: the network, or a provider that cannot serve the block. */
  const UNCHECKED = [
    "network",
    "timedOut",
    "tlsError",
    "toolMissing",
    "notConfigured",
    "providerFailed",
    "unsupportedProtocolVersion",
  ] as const satisfies ReadonlyArray<CredentialErrorKind>
  /** Every other kind: the provider refuses the login, or fails in a way that says nothing of it. */
  const REFUSED = CredentialErrorKind.literals.filter(
    (kind) => !(UNCHECKED as ReadonlyArray<CredentialErrorKind>).includes(kind),
  )

  /** Finds the login in the environment, as on the first start, and fails the check of its saved values with `kind`. */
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
      // It looked in no source, so what it signed in with is not asked for again.
      expect({ kind, detected: detectedIn(calls) }).toEqual({ kind, detected: [["values"]] })
      expect(on.database.events().filter(({ kind: saved }) => saved === "credential")).toHaveLength(
        1,
      )
    }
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

  it("gives the first run after such a resume the login it had, and the block stays Ready", async () => {
    const on = machine(`${PINNED}\n\n<Echo id="echo" envFrom={["cloud"]} />`)
    await start(on, signedIn, { providers: { cloud: inEnvironment } })
    // A plugin that started again holds no login, and is offline: its env says so, and so does its check.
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
    /**
     * Values that go to a run's environment, to the block's outputs, or to
     * both, one of which is the path of a file the provider wrote. The block
     * declares no `CLOUD_ACCOUNT` output, so that value shows only in a run.
     */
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
    /** Finds the login in the environment, as on the first start, and gives `ROUTED`. */
    const routed = (): ScriptedProvider => ({ ...inEnvironment(), env: Effect.succeed(ROUTED) })
    /** The same provider offline: it cannot check the saved login, and finds none in the environment. */
    const offline = (): ScriptedProvider => ({
      ...routed(),
      detect: (sources) =>
        sources.some((source) => source.kind === "values")
          ? Effect.fail(new CredentialError({ kind: "network", message: "Offline." }))
          : Effect.succeed(Option.none()),
    })

    /** Where each value of the block's saved login goes, as a set (sorted), and whether it is a file, as the session store holds it. */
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

  it("keeps a saved login through a close while the block checked another it found", async () => {
    const on = machine('<CloudLogin id="cloud" />')
    const confirmed = Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      yield* rb.until("cloud", "Found")
      yield* rb.act("cloud", { _tag: "Confirm" })
      return rb
    })
    await start(
      on,
      Effect.flatMap(confirmed, (rb) => rb.until("cloud", "Ready")),
      { providers: { cloud: inEnvironment } },
    )
    const saved = on.database.events().filter(({ kind }) => kind === "credential")
    expect(saved).toHaveLength(1)
    // Its provider no longer finds the saved login, finds one in the environment, and never checks it.
    const checking = (): ScriptedProvider => ({ ...inEnvironment(), env: Effect.never })
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* confirmed
        yield* rb.until("cloud", "Confirming")
        yield* rb.close
      }),
      { providers: { cloud: checking } },
    )
    expect(on.database.events().filter(({ kind }) => kind === "credential")).toEqual(saved)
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
    // A trusted session starts the block's lifecycle in the step that trusts it.
    expect(view.credential).toBeUndefined()
    expect(view.status).toEqual(UNTRUSTED)
    expect(calls).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

describe("saving a session", () => {
  const NOTE = ['<Form id="note">', "```yaml", "- name: text", "  type: string", "```", "</Form>"]
  /** A runbook with a block of each kind a session saves, and `note`, a form no part reads. */
  const EVERY_PART = [FORM, NOTE.join("\n"), DEPLOY, '<Wrap id="done" />', PINNED].join("\n\n")

  type Opened = Effect.Success<typeof open>
  /** The JSON an event saved, as the test cipher lets a test read it. */
  const plain = (row: EventRow) => Option.getOrThrow(testPlaintext(row.payload))
  /** The JSON the database holds of the block's state of `kind`, the session's own for "": none for nothing. */
  const savedText = (database: MemorySessionDatabase, block: string, kind: string) => {
    const row = database.events().find((event) => event.block === block && event.kind === kind)
    return row === undefined ? "" : plain(row)
  }
  const onlyRow = (database: MemorySessionDatabase) => database.sessions()[0]!

  /** Makes generated files, and reviews `main.tf`. */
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

  /**
   * Each part a session saves: how to refuse its save once, the change
   * that saves it, and whether the database holds it as changed.
   */
  const PARTS: ReadonlyArray<{
    readonly part: string
    readonly refuse: (database: MemorySessionDatabase) => Deferred.Deferred<void>
    readonly change: (rb: Opened, on: Machine) => Effect.Effect<unknown, unknown, Engine | Caller>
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
          // An update that changes no part but the note's values.
          yield* rb.set("note", { text: "nudge" })
          // Before the close, which saves again whatever came before.
          return saved(on.database)
        }),
        { providers: { cloud: inEnvironment } },
      )
      expect(held).toBe(true)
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
        // Three updates, each with each form's values still to save.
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
        // One save: the trust, refused again, then the form's values, which go in.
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
        // The form's values, saved again, are refused for another reason, then go in.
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

  /** The session another Runbooks keeps, as `takeName` says. */
  const ELSEWHERE = decodeId("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")
  /** What another Runbooks does to the same database as `on`'s. */
  const elsewhere = <A, E>(on: Machine, effect: Effect.Effect<A, E, SessionStore>) =>
    Effect.provide(effect, testSessionStore({ database: on.database }))

  /**
   * Renames the session `name`, which another Runbooks's session takes
   * after this one checked that no session has it, before its save.
   */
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
            name,
            runbook: "/rb/other.mdx",
            runbookHash: rb.view.trust.hash,
            createdAt: 0,
            firstSequence: 0,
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
          // The other Runbooks gives the name up.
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

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/** Saves `row` in the machine's database as it would be after time passed. */
const putSession = (on: Machine, row: SessionRow) =>
  Effect.runPromise(
    Effect.flatMap(SessionDatabase, (db) => db.putSession(row)).pipe(
      Effect.provide(on.database.layer),
    ),
  )

/** Opens the runbook in one start, gives it a value and files in both its folders, and gives its row. */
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

/**
 * A trash on `on`, as the app's: each folder it takes goes to /trash, named
 * as it was, files and all; a folder with no files is none to take.
 * `refusing`, it takes none.
 */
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
  /** A machine whose files the test changes between starts, as a person may while the app is closed. */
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

  // The broken check first, then the one that finds its folder, then the
  // one that doesn't: each check runs in turn, so once the last has
  // started its block over, the others have answered.
  const RUNBOOK_CHECKED = [
    '<Checked id="broken" url="https://example.com/acme/broken.git" />',
    '<Checked id="kept" url="https://example.com/acme/kept.git" />',
    '<Checked id="lost" url="https://example.com/acme/lost.git" />',
    '<Run id="after" command="deploy" dependsOn="lost" />',
  ].join("\n\n")

  /** Runs each of `blocks`, each a `<Checked>`, and gives the folder each made, by block. */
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

  /** Waits until the session sends `tag` about `block`. */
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

  /** Waits until the session withdraws `block`'s outputs. */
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
        // Clients hear that it says something.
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
    // The block that waits for it waits again, and its repository is no longer the session's.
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
    // The block that waits for it still has what it waits for, and the repository is still the session's.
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
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        for (const block of ["kept", "changed", "replaced", "dropped"])
          yield* withdrawn(session, block)
        const said = yield* rb.task("kept")
        // Another block first, so `kept` moves; `changed` names another repository; `replaced` is a Run.
        yield* disk.writeFile(
          RUNBOOK,
          [
            '<Run id="first" command="deploy" />',
            checkedOf("kept"),
            checkedOf("changed", "elsewhere"),
            '<Run id="replaced" command="deploy" />',
          ].join("\n\n"),
        )
        const reloaded = yield* engine.reloadRunbook(session, "read")
        const after = {
          kept: yield* rb.task("kept"),
          changed: yield* rb.task("changed"),
          replaced: yield* rb.task("replaced"),
        }
        yield* disk.writeFile(
          RUNBOOK,
          ["kept", "changed", "replaced", "dropped"].map((id) => checkedOf(id)).join("\n\n"),
        )
        const back = yield* engine.reloadRunbook(session, "read")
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

  /**
   * Lets every fiber the step before forked or woke run until it waits:
   * each check runs in a fiber of its own (`checkResumed`), and applies its
   * answer in the same fiber, with nothing to wait on in between.
   */
  const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
  })

  /** The `<Checked>` urls in `checksAsked`, in order, once every check the step before forked has started. */
  const askedSoFar = Effect.andThen(
    settle,
    Effect.sync(() => [...checksAsked]),
  )

  /** The `<Checked>` urls in `checksAsked`, in order, once it holds `count`, polling each millisecond. Dies after five seconds. */
  const askedAtLeast = (count: number) =>
    Effect.gen(function* () {
      for (let tries = 0; tries < 5000; tries++) {
        if (checksAsked.length >= count) return [...checksAsked]
        yield* Effect.sleep("1 millis")
      }
      return yield* Effect.die(
        new Error(`Fewer than ${count} checks started: ${checksAsked.join(", ")}`),
      )
    })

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
    // A script one block names changed: the session comes back untrusted, and the checked blocks keep their runs.
    on.files["/rb/deploy.sh"] = "echo 2"
    checksAsked.length = 0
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
    checksAsked.length = 0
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
    // A script one block names changed: the session comes back untrusted, and checks nothing yet.
    on.files["/rb/deploy.sh"] = "echo 2"
    checksAsked.length = 0
    const seen = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        // Another block first, so the reload keeps `lost` at another place.
        yield* disk.writeFile(
          RUNBOOK,
          ['<Run id="first" command="deploy" />', lost, deploy].join("\n\n"),
        )
        const reloaded = yield* engine.reloadRunbook(session, "read")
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
    // A script one block names changed: the session comes back untrusted, and checks nothing yet.
    on.files["/rb/deploy.sh"] = "echo 2"
    checksAsked.length = 0
    const seen = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        // `changed` names another repository, so it starts over; `dropped` goes.
        yield* disk.writeFile(RUNBOOK, [checkedOf("changed", "elsewhere"), deploy].join("\n\n"))
        const reloaded = yield* engine.reloadRunbook(session, "read")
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
    // A script one block names changed: the session comes back untrusted, and checks nothing yet.
    on.files["/rb/deploy.sh"] = "echo 2"
    checksAsked.length = 0
    const asked = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        // `kept` stays as it was; a second block of its id follows it.
        yield* disk.writeFile(RUNBOOK, [kept, kept, deploy].join("\n\n"))
        expect(yield* engine.reloadRunbook(session, "read")).toEqual({ _tag: "Reloaded" })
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
    // A script one block names changed: the session comes back untrusted, and checks nothing yet.
    on.files["/rb/deploy.sh"] = "echo 2"
    checksAsked.length = 0
    const asked = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        // Both stay as they were, in each other's places.
        yield* disk.writeFile(RUNBOOK, [second, first, deploy].join("\n\n"))
        expect(yield* engine.reloadRunbook(session, "read")).toEqual({ _tag: "Reloaded" })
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
    // A script one block names changed: the session comes back untrusted, and checks nothing yet.
    on.files["/rb/deploy.sh"] = "echo 2"
    checksAsked.length = 0
    const seen = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const { session } = rb.view
        yield* rb.reset("reset")
        const { trust } = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: trust.hash })
        // `kept` is checked: by then, any check of `reset` has started too.
        yield* askedAtLeast(1)
        return { asked: yield* askedSoFar, reset: yield* rb.task("reset") }
      }),
    )
    expect(seen.asked).toEqual(["https://example.com/acme/kept.git"])
    expect(seen.reset.status).toEqual({ _tag: "Idle" })
    expect(seen.reset.notices).toBeUndefined()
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
    slowCheck.release = Deferred.makeUnsafe()
    slowCheck.answered = Deferred.makeUnsafe()
    const after = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.run("ran")
        yield* rb.reset("reset")
        yield* Deferred.succeed(slowCheck.release, undefined)
        yield* Deferred.await(slowCheck.answered)
        // Each answer is applied in its check's fiber after `answered`, and
        // the answer the test expects changes nothing it could wait for.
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
  /** A sign-in that stands for something outside the session, and a plain one, as AwsAuth's is. */
  const LOGINS = [
    '<Outside id="login" account="111" role="Admin" />',
    '<CloudLogin id="plain" account="111" role="Admin" />',
  ].join("\n\n")
  const READS_LOGIN =
    '<Script id="inspect" envFrom="login" command="deploy" outputs={["url", "secretToken"]} />'

  /** Opens the session, trusts it, and waits for each of `logins` to be ready. */
  const signedInTo = (...logins: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const rb = yield* open
      yield* rb.trust
      for (const login of logins) yield* rb.until(login, "Ready")
      return rb
    })

  /** What `fromEarlierRun` is for each of `blocks`, by block: true, or absent. */
  const marksOf = (rb: Effect.Success<typeof open>, blocks: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const marks: Record<string, true | undefined> = {}
      for (const block of blocks) marks[block] = (yield* rb.task(block)).fromEarlierRun
      return marks
    })

  const IN_ENVIRONMENT = { providers: { cloud: inEnvironment } }

  it("marks the outputs a resumed script took back, when it read a sign-in that stands for something outside the session, and drops the mark once it runs again", async () => {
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
    // A run of this session's is not from an earlier one.
    expect(first.fromEarlierRun).toBeUndefined()

    const resumed = await start(
      on,
      Effect.gen(function* () {
        const rb = yield* signedInTo("login")
        const taken = yield* rb.task("inspect")
        // The outputs are still published, and the block still runs: nothing waits for the mark.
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

  it("marks the block that reads what stands outside, and not one that reads a plain sign-in, nothing, or only waits for the marked one", async () => {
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
      "plain-reader": undefined,
      nothing: undefined,
      waits: undefined,
      // It read the login, and has no outputs to describe it.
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
    expect(marks).toEqual({ "old-prop": true, "plain-old-prop": undefined })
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
        // What the downstream script took back was made from the earlier outputs.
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
    laterRuns.deployThenHang = 0
    laterRuns.deployThenFail = 0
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
    laterRuns.deployThenHang = 0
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

    /** The blocks each of the form's fields says its outputs are from an earlier run of, by field. */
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
          // A field typed with a reference reads the outputs as a linked default does.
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
      // The window reads a form's fields again when it is told they changed.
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
      // The replaced chip reads nothing now; the other fields' still read the block's outputs.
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
  /** A form whose defaults are `region`, `count`, `tags` and `note`, as a runbook of one release or the next gives them. */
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

  /** Each field's value as the resumed session's form shows it. */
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
    // `region` and `note` were never edited: they take what the runbook gives now.
    expect(values["region"]).toEqual(shown("us-east-1"))
    expect(values["note"]).toEqual(shown("hello"))
    // The rest the person changed, so they keep it: each one differs from its default of that time.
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

  /** The states of the parts of `use`'s next run, by variable, and its status. */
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
        // Each block gives its output, so only what was entered for a sensitive one stays hidden.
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
        yield* engine.reloadRunbook(session, "read")
        // The picker gives its output again, no longer sensitive.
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
    // Start 1: trust and run the block, so the saved session holds a done run its block checks on resume.
    await start(
      on,
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.run("kept")
      }),
    )
    // Its trust is forgotten while the app is closed (the palette's forget): it resumes untrusted, its run kept to be checked.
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
        // The check waits on the environment: the trust is given, and not yet remembered.
        yield* Deferred.await(waiting).pipe(Effect.timeout(Duration.seconds(5)))
        on.files[RUNBOOK] = `${BLOCK}\n\nA line no one has read.\n`
        yield* engine.reloadRunbook(session, "read")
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
  /** A block of each class, in an untrusted session: instruction mode, where marks are made, runs nothing. */
  const EACH_CLASS = [
    '<Note id="note" title="Read me" />',
    FORM,
    DEPLOY,
    '<CloudLogin id="cloud" />',
  ]
  const EACH = ["note", "form", "deploy", "cloud"]

  /** The blocks a session's view shows marked done, in its order. */
  const markedIn = (view: {
    readonly blocks: ReadonlyArray<BlockSummary>
  }): ReadonlyArray<string> =>
    view.blocks.flatMap((block) => (block.markedDone === true ? [block.block] : []))

  /** Each `MarkedDoneChanged` and `SessionFinished` among `events`, in order. */
  const marksIn = (events: ReadonlyArray<EventEnvelope>): ReadonlyArray<Record<string, unknown>> =>
    events.flatMap(({ event }) =>
      event._tag === "MarkedDoneChanged" || event._tag === "SessionFinished" ? [event] : [],
    )

  /** The blocks the database holds a mark for. */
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
    // A display block has no status.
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
    // The mark and the finish are logged in one step, at one time.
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
        // Another command: the block starts over.
        on.files[RUNBOOK] = '<Run id="deploy" command="half" outputs={["url", "secretToken"]} />'
        expect(yield* engine.reloadRunbook(rb.view.session, "read")).toEqual({ _tag: "Reloaded" })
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
    counted.runs = 0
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
        // A run the mark started would be over once this returns.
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
        // The script counts a run, and a run of the marked block is what its waiter waits for.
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
