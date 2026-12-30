import { Clock, Duration, Effect, Fiber, Layer, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineTask,
  endWithExitCode,
  type GitCredentialRef,
  type RunEnv,
  type TaskEvent,
  type TaskInput,
  TaskFailed,
  type TaskValues,
} from "@runbooks/blocks-core/contract"
import type { EnvPrefix } from "@runbooks/blocks-core/given"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type {
  CredentialAction,
  CredentialState,
  CredentialStateTag,
} from "../credential/lifecycle.ts"
import type { CredentialProviders } from "../credential/provider.ts"
import type { Registry } from "@runbooks/blocks-core/registry"
import { Engine, type LiveEnvironment, RunbookReloads } from "../engine/engine.ts"
import { RUN_VARIABLES, type RunFile } from "../engine/runFiles.ts"
import type { FormValues } from "../engine/session.ts"
import type { SettingsStore } from "../engine/settings.ts"
import {
  type ActResult,
  type BlockView,
  Caller,
  type EnterOutputsResult,
  type EventEnvelope,
  type OutputView,
  type RunResult,
  type SetValuesResult,
} from "../engine/protocol.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { collectOutput, ProcessSpawner } from "../services/ProcessSpawner.ts"
import { SystemTrust, type SystemTrustShape } from "../services/SystemTrust.ts"
import { testCredentialProviders } from "./TestCredentialProviders.ts"
import { testSettingsStore } from "./TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "./TestLayer.ts"
import type { MemorySessionDatabase } from "./TestSessionDatabase.ts"
import { testSessionStore } from "./TestSessionStore.ts"
import { TOY_REGISTRY } from "./toyRegistry.ts"
import { statusOf } from "./views.ts"

const blockId = Schema.decodeSync(BlockId)

/** Wall time reads `ahead()` milliseconds later, as after a sleep; sleeps and monotonic time stay `clock`'s. */
const aheadBy = (clock: TestClock.TestClock, ahead: () => number): TestClock.TestClock => {
  const millis = () => clock.currentTimeMillisUnsafe() + ahead()
  const nanos = () => clock.currentTimeNanosUnsafe() + BigInt(ahead()) * BigInt(1_000_000)
  return {
    stateUnsafe: () => clock.stateUnsafe(),
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration),
    adjust: (duration) => clock.adjust(duration),
    setTime: (timestamp) => clock.setTime(timestamp),
    withLive: (effect) => clock.withLive(effect),
  }
}

export const revealed = (env: RunEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.value(value)]))

const write = (input: TaskInput<string>, file: RunFile, lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (lines.length === 0) return
    const at = input.env[file]
    if (at === undefined) return yield* new TaskFailed({ message: `The run has no ${file}.` })
    const fs = yield* FileSystem
    yield* fs
      .appendFile(Redacted.value(at), lines.map((line) => `${line}\n`).join(""))
      .pipe(Effect.mapError(() => new TaskFailed({ message: `${file} could not be written.` })))
  })

export const runWritingEnv = defineTask({
  ...TOY_REGISTRY.Run,
  run: (p, input) => Stream.fromEffectDrain(write(input, "RUNBOOK_ENV", p.args ?? [])),
})

const leave = (
  input: TaskInput<string>,
  files: ReadonlyArray<readonly [path: string, content: string]>,
  variable: "GENERATED_FILES" | "RUNBOOK_PLAN_DIR" = "GENERATED_FILES",
) =>
  Effect.gen(function* () {
    const folder = input.env[variable]
    if (files.length === 0) return
    if (folder === undefined)
      return yield* new TaskFailed({ message: `The run has no ${variable}.` })
    const fs = yield* FileSystem
    for (const [name, content] of files) {
      const at = `${Redacted.value(folder)}/${name}`
      yield* fs.mkdir(at.slice(0, at.lastIndexOf("/")), { recursive: true }).pipe(
        Effect.andThen(fs.writeFile(at, content)),
        Effect.mapError(() => new TaskFailed({ message: `${name} could not be written.` })),
      )
    }
  })

export const planOf = (unit: string, resources: number, depth = 0): string => {
  const after =
    depth === 0
      ? JSON.stringify({ input: "v".repeat(250) })
      : `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`
  const changes = Array.from(
    { length: resources },
    (_unused, i) =>
      `{"address":${JSON.stringify(`terraform_data.${unit.replaceAll("/", "_")}_${i}`)},"change":{"actions":["create"],"before":null,"after":${after}}}`,
  )
  return `{"format_version":"1.2","resource_changes":[${changes.join(",")}]}`
}

export const outputsOnlyPlan = (count: number): string =>
  JSON.stringify({
    format_version: "1.2",
    resource_changes: [],
    output_changes: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `output_${i}_${"x".repeat(2_500)}`,
        { actions: ["create"] },
      ]),
    ),
  })

const declared = (names: ReadonlyArray<string> | undefined) =>
  Object.fromEntries((names ?? []).map((key) => [key, { sensitive: key.startsWith("secret") }]))

type Input = TaskInput<string> & { readonly gitCredential?: GitCredentialRef }

interface Noted {
  readonly inputs: Map<string, Input>
  readonly pathsValues: Map<string, TaskValues>
  readonly printed: Map<string, ReadonlyArray<string>>
  readonly wrote: Map<string, number>
}

const envRegistry = ({ inputs, pathsValues, printed, wrote }: Noted) => {
  const runs = new Map<string, number>()
  const run = defineTask({
    ...TOY_REGISTRY.Run,
    paths: (p, values) => {
      pathsValues.set(p.command ?? "", values)
      return {}
    },
    run: (p, input) =>
      Stream.fromEffectDrain(
        Effect.suspend(() => {
          const label = p.command ?? ""
          const count = (runs.get(label) ?? 0) + 1
          runs.set(label, count)
          inputs.set(label, input)
          const lines = (p.args ?? []).map((line) => line.replace("#", String(count)))
          return write(input, "RUNBOOK_ENV", lines)
        }),
      ),
  })
  return {
    ...TOY_REGISTRY,
    Run: run,
    Fresh: defineTask({ ...run, name: "Fresh", freshPath: true }),
    Script: defineTask({
      name: "Script",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({
        label: Schema.String,
        writesOutput: Schema.optionalKey(Schema.Array(Schema.String)),
        writesEnv: Schema.optionalKey(Schema.Array(Schema.String)),
        writesGenerated: Schema.optionalKey(
          Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
        ),
        leavesMany: Schema.optionalKey(Schema.Int),
        plans: Schema.optionalKey(Schema.Array(Schema.String)),
        planResources: Schema.optionalKey(Schema.Int),
        planDepth: Schema.optionalKey(Schema.Int),
        planOutputs: Schema.optionalKey(Schema.Int),
        reports: Schema.optionalKey(Schema.Int),
        repository: Schema.optionalKey(BlockId),
        declares: Schema.optionalKey(Schema.Array(Schema.String)),
        ends: Schema.optionalKey(Schema.Array(Schema.Union([Schema.Int, Schema.Literal("never")]))),
        timeLimitMillis: Schema.optionalKey(Schema.Int),
      }),
      children: { kind: "none" },
      references: { repository: "repository" },
      provides: ["env"],
      effects: ["process"],
      outputs: (p) => declared(p.declares),
      timeLimit: (p) => p.timeLimitMillis,
      run: (p, input) =>
        Stream.unwrap(
          Effect.gen(function* () {
            inputs.set(p.label, input)
            yield* write(input, "RUNBOOK_OUTPUT", p.writesOutput ?? [])
            yield* write(input, "RUNBOOK_ENV", p.writesEnv ?? [])
            yield* leave(input, [
              ...(p.writesGenerated ?? []),
              ...Array.from(
                { length: p.leavesMany ?? 0 },
                (_, i) => [`many/${i}`, `${i}`] as const,
              ),
            ])
            yield* leave(
              input,
              (p.plans ?? []).map(
                (unit) =>
                  [
                    `${unit}/tfplan.json`,
                    p.planOutputs === undefined
                      ? planOf(unit, p.planResources ?? 1, p.planDepth ?? 0)
                      : outputsOnlyPlan(p.planOutputs),
                  ] as const,
              ),
              "RUNBOOK_PLAN_DIR",
            )
            const count = wrote.get(p.label) ?? 0
            wrote.set(p.label, count + 1)
            const ends = p.ends ?? [0]
            const how = ends[Math.min(count, ends.length - 1)] ?? 0
            const end: Stream.Stream<TaskEvent<never>, TaskFailed> = how === "never"
              ? Stream.never
              : endWithExitCode(how)
            const reported = Array.from({ length: p.reports ?? 0 }, (_, i) => `/reported/${i}`)
            const reports: ReadonlyArray<TaskEvent<never>> = [
              ...reported.map((path) => ({
                _tag: "File" as const,
                path,
                change: "created" as const,
              })),
              ...reported
                .slice(0, 1)
                .map((path) => ({ _tag: "File" as const, path, change: "modified" as const })),
            ]
            return Stream.concat(Stream.fromIterable(reports), end)
          }),
        ),
      instruction: () => [],
    }),
    Clone: defineTask({
      ...TOY_REGISTRY.Clone,
      run: (p, input) => Stream.fromEffectDrain(Effect.sync(() => inputs.set(p.url, input))),
    }),
    Still: defineTask({
      ...TOY_REGISTRY.Run,
      name: "Still",
      effects: ["files"],
      run: (p, input) =>
        Stream.fromEffectDrain(Effect.sync(() => inputs.set(p.command ?? "", input))),
    }),
    Shell: defineTask({
      name: "Shell",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({
        label: Schema.String,
        script: Schema.String,
        declares: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
      children: { kind: "none" },
      references: {},
      provides: ["env"],
      effects: ["process"],
      outputs: (p) => declared(p.declares),
      run: (p, input) =>
        Stream.unwrap(
          Effect.gen(function* () {
            inputs.set(p.label, input)
            const spawner = yield* ProcessSpawner
            const proc = yield* spawner.spawn("/bin/bash", ["-c", p.script], {
              env: revealed(input.env),
              cwd: input.cwd,
            })
            const { exitCode, stdout } = yield* collectOutput(proc, 10_000)
            printed.set(p.label, stdout)
            return endWithExitCode(exitCode)
          }).pipe(Effect.mapError((error) => new TaskFailed({ message: `bash: ${error._tag}` }))),
        ),
      instruction: () => [],
    }),
  }
}

export interface EnvSession {
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown, Caller>
  readonly start: (block: string) => Effect.Effect<void, unknown, Caller>
  readonly wait: (block: string) => Effect.Effect<BlockStatus | undefined, unknown, Caller>
  readonly stop: (block: string) => Effect.Effect<BlockStatus | undefined, unknown, Caller>
  readonly reset: (block: string) => Effect.Effect<void, unknown, Caller>
  readonly status: (block: string) => Effect.Effect<BlockStatus | undefined, unknown, Caller>
  readonly set: (
    block: string,
    values: Readonly<Record<string, string>>,
  ) => Effect.Effect<SetValuesResult, unknown, Caller>
  readonly submit: (block: string) => Effect.Effect<RunResult, unknown, Caller>
  readonly enter: (
    block: string,
    outputs: ReadonlyArray<readonly [from: string, key: string, value: string]>,
  ) => Effect.Effect<EnterOutputsResult, unknown, Caller>
  readonly outputs: Effect.Effect<
    Readonly<Record<string, Readonly<Record<string, OutputView>>>>,
    unknown,
    Caller
  >
  readonly envOf: (label: string) => Record<string, string>
  readonly runFilesOf: (label: string) => Record<string, string>
  readonly inputOf: (label: string) => Input | undefined
  readonly pathsValuesOf: (label: string) => TaskValues | undefined
  readonly wrote: (label: string) => number
  readonly printedBy: (label: string) => ReadonlyArray<string> | undefined
  readonly view: (block: string) => Effect.Effect<BlockView, unknown, Caller>
  readonly act: (
    block: string,
    action: CredentialAction,
  ) => Effect.Effect<ActResult, unknown, Caller>
  readonly until: (
    block: string,
    tag: CredentialStateTag,
  ) => Effect.Effect<CredentialState, unknown, Caller>
  readonly reload: (runbook: string) => Effect.Effect<void, unknown, Caller>
  readonly close: Effect.Effect<ReadonlyArray<EventEnvelope>, unknown, Caller>
}

export type UseEnvSession<A> = (
  rb: EnvSession,
) => Effect.Effect<A, unknown, Engine | Caller | SettingsStore>

export const withEnvSession = <A>(
  setup: {
    readonly file: string
    readonly workingFolders: string
    readonly processEnvironment: Readonly<Record<string, string>>
    readonly liveEnvironment?: LiveEnvironment
    readonly fileSystem: Layer.Layer<FileSystem>
    readonly spawner: Layer.Layer<ProcessSpawner>
    readonly providers?: Layer.Layer<CredentialProviders, never, FileSystem>
    readonly settings?: Layer.Layer<SettingsStore>
    readonly testClock?: boolean
    readonly wallClockAhead?: () => number
    readonly formValues?: FormValues
    readonly envPrefixes?: ReadonlyMap<BlockId, EnvPrefix>
    readonly systemTrust?: SystemTrustShape
    readonly blocks?: Registry
    readonly database?: MemorySessionDatabase
  },
  use: UseEnvSession<A>,
): Promise<A> => {
  const noted: Noted = {
    inputs: new Map(),
    pathsValues: new Map(),
    printed: new Map(),
    wrote: new Map(),
  }
  return Effect.runPromise(
    Effect.gen(function* () {
      const engine = yield* Engine
      const reloads = yield* RunbookReloads
      const files = yield* FileSystem
      const opened = yield* engine.openSession({ path: setup.file })
      if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
      const { session, trust } = opened.session
      const recording = yield* Effect.forkChild(Stream.runCollect(engine.events({ session })))
      yield* engine.trustSession({ session, hash: trust.hash })
      const target = (block: string) => ({ session, block: blockId(block) })
      const start = (block: string) =>
        Effect.gen(function* () {
          const started = yield* engine.runBlock(target(block))
          if (started._tag !== "Started") throw new Error(`${block}: ${JSON.stringify(started)}`)
        })
      const wait = (block: string) =>
        Effect.map(engine.waitForBlock({ ...target(block), timeoutMillis: 15_000 }), (ended) =>
          statusOf(ended.block),
        )
      const envGiven = (label: string) => {
        const input = noted.inputs.get(label)
        if (input === undefined) throw new Error(`${label} did not run`)
        return Object.entries(revealed(input.env))
      }
      const isRunFile = (name: string) => RUN_VARIABLES.some((variable) => variable === name)
      const cursors = new Map<string, number>()
      const until = (block: string, tag: CredentialStateTag) => {
        const after = cursors.get(block)
        return engine.events({ session, ...(after === undefined ? {} : { after }) }).pipe(
          Stream.filter(
            (envelope) =>
              envelope.event._tag === "CredentialChanged" &&
              envelope.event.block === block &&
              envelope.event.state._tag === tag,
          ),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
          Effect.timeoutOrElse({
            duration: Duration.seconds(5),
            orElse: () => Effect.die(new Error(`${block} did not move to ${tag}`)),
          }),
          Effect.flatMap(({ sequence, event }) => {
            cursors.set(block, sequence)
            return event._tag === "CredentialChanged"
              ? Effect.succeed(event.state)
              : Effect.die(event)
          }),
        )
      }
      return yield* use({
        run: (block) => Effect.andThen(start(block), wait(block)),
        start,
        wait,
        stop: (block) => Effect.andThen(engine.cancelBlock(target(block)), wait(block)),
        reset: (block) => engine.resetBlock(target(block)),
        status: (block) => Effect.map(engine.getBlock(target(block)), statusOf),
        set: (block, values) => engine.setValues({ ...target(block), values }),
        submit: (block) => engine.runBlock(target(block)),
        enter: (block, outputs) =>
          engine.enterOutputs({
            ...target(block),
            outputs: outputs.map(([from, key, value]) => ({ block: blockId(from), key, value })),
          }),
        outputs: engine.getOutputs({ session }),
        envOf: (label) => Object.fromEntries(envGiven(label).filter(([name]) => !isRunFile(name))),
        runFilesOf: (label) =>
          Object.fromEntries(envGiven(label).filter(([name]) => isRunFile(name))),
        inputOf: (label) => noted.inputs.get(label),
        pathsValuesOf: (label) => noted.pathsValues.get(label),
        printedBy: (label) => noted.printed.get(label),
        wrote: (label) => noted.wrote.get(label) ?? 0,
        view: (block) => engine.getBlock(target(block)),
        act: (block, action) => engine.actOnCredential({ ...target(block), action }),
        until,
        reload: (runbook) =>
          Effect.gen(function* () {
            yield* files.writeFile(setup.file, runbook)
            yield* reloads.reload(session, "read", "watcher")
            const reloaded = yield* engine.getSession({ session })
            yield* engine.trustSession({ session, hash: reloaded.trust.hash })
          }),
        close: Effect.andThen(engine.closeSession({ session }), Fiber.join(recording)),
      })
    }).pipe(
      Effect.provide(
        Engine.layer({
          registry: { ...envRegistry(noted), ...setup.blocks },
          appVersion: "0.31.0",
          workingFolders: setup.workingFolders,
          stateFolders: "/state",
          processEnvironment: setup.processEnvironment,
          ...(setup.liveEnvironment === undefined
            ? {}
            : { liveEnvironment: setup.liveEnvironment }),
          ...(setup.formValues === undefined ? {} : { formValues: setup.formValues }),
          ...(setup.envPrefixes === undefined ? {} : { envPrefixes: setup.envPrefixes }),
        }),
      ),
      setup.systemTrust === undefined
        ? (effect) => effect
        : Effect.provideService(SystemTrust, setup.systemTrust),
      Effect.provide(setup.providers ?? testCredentialProviders({}, [])),
      Effect.provide(setup.settings ?? testSettingsStore()),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(
        testSessionStore(setup.database === undefined ? {} : { database: setup.database }),
      ),
      Effect.provide(Layer.merge(setup.fileSystem, setup.spawner)),
      Effect.provideService(Caller, { origin: "person" }),
      (effect) => {
        const ahead = setup.wallClockAhead
        return ahead === undefined
          ? effect
          : TestClock.testClockWith((clock) =>
              Effect.provideService(effect, Clock.Clock, aheadBy(clock, ahead)),
            )
      },
      setup.testClock === true ? Effect.provide(TestClock.layer()) : (effect) => effect,
    ),
  )
}
