import path from "node:path"
import { Effect, type Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  type RepositoryRef,
  Root,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { Registry } from "@runbooks/blocks-core/registry"
import { Engine, RunbookReloads } from "../engine/engine.ts"
import { type ApprovalId, Caller, type SessionId, type SettingsChange } from "../engine/protocol.ts"
import { SettingsStore } from "../engine/settings.ts"
import { FileSystem } from "../services/FileSystem.ts"
import type { GitClientShape } from "../services/GitClient.ts"
import { testCredentialProviders } from "./TestCredentialProviders.ts"
import { testSettingsStore } from "./TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "./TestLayer.ts"
import { testSessionStore } from "./TestSessionStore.ts"
import { statusOf } from "./views.ts"
import { TOY_REGISTRY, toyFormSpec } from "./toyRegistry.ts"

const blockId = Schema.decodeSync(BlockId)

type Input = TaskInput<string> & { readonly repository?: RepositoryRef }
type Seen = Map<string, Input>

export const CLONE_QUESTION = {
  heading: "The folder is already there",
  message: "Delete it and clone in its place, or use it as it is.",
  choices: [
    { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
    { key: "use", label: "Use existing", does: "It uses the folder already there, as it is." },
  ],
} as const

export const ASKS_CHOICES = [{ key: "go", label: "Go", does: "It goes." }] as const

const rootsRegistry = (seen: Seen, cloning: Effect.Effect<void>) => {
  const note = (label: string) => (input: Input) =>
    Stream.fromEffectDrain(Effect.sync(() => seen.set(label, input)))
  return {
    ...TOY_REGISTRY,
    Touch: defineTask({
      name: "Touch",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({
        label: Schema.String,
        root: Root,
        path: Schema.String,
        repository: Schema.optionalKey(BlockId),
      }),
      children: { kind: "none" },
      references: { repository: "repository" },
      runbookFiles: () => [],
      provides: ["run"],
      effects: ["files"],
      outputs: () => ({}),
      paths: (p) => ({ target: { root: p.root, path: p.path } }),
      run: (p, input) => note(p.label)(input),
      instruction: () => [],
    }),
    Clone: defineTask({
      name: "Clone",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({
        label: Schema.String,
        localPath: Schema.optionalKey(Schema.String),
        fresh: Schema.optionalKey(Schema.Boolean),
        branch: Schema.optionalKey(Schema.String),
        listed: Schema.optionalKey(Schema.Boolean),
      }),
      children: { kind: "none" },
      references: {},
      runbookFiles: () => [],
      provides: ["run"],
      effects: ["repository", "network"],
      outputs: () => ({}),
      fields: (p) =>
        Effect.succeed(
          toyFormSpec([{ name: "localPath", type: "string", default: p.localPath ?? "repo" }]),
        ),
      paths: (_p, values) => {
        const field = values.get("localPath")
        const localPath = field === undefined ? undefined : Redacted.value(field)
        return { target: { root: "working", path: typeof localPath === "string" ? localPath : "" } }
      },
      repository: "target",
      listsRepository: (p) => p.listed !== false,
      question: {
        choices: CLONE_QUESTION.choices,
        ask: (p, { paths }) =>
          Effect.gen(function* () {
            if (p.fresh !== true || !(yield* (yield* FileSystem).exists(paths.target)))
              return Option.none()
            const { heading, message } = CLONE_QUESTION
            return Option.some({
              subject: paths.target,
              heading,
              message,
              choices: ["delete", "use"] as const,
            })
          }),
      },
      run: (p, input) =>
        Stream.concat(
          Stream.concat(
            Stream.fromEffectDrain(
              Effect.gen(function* () {
                const target = input.paths["target"]
                if (target !== undefined && Option.contains(input.answer, "delete"))
                  yield* (yield* FileSystem)
                    .rm(target, { recursive: true, force: true })
                    .pipe(Effect.orDie)
                yield* cloning
              }),
            ),
            note(p.label)(input),
          ),
          p.branch === undefined
            ? Stream.empty
            : Stream.make({ _tag: "CheckedOut", branch: p.branch } as const),
        ),
      instruction: () => [],
    }),
    Asks: defineTask({
      name: "Asks",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({
        label: Schema.String,
        subject: Schema.String,
        repeat: Schema.optionalKey(Schema.Int),
        subjectLabel: Schema.optionalKey(Schema.String),
        heading: Schema.optionalKey(Schema.String),
        message: Schema.optionalKey(Schema.String),
      }),
      children: { kind: "none" },
      references: {},
      runbookFiles: () => [],
      provides: ["run"],
      effects: ["files"],
      outputs: () => ({}),
      question: {
        choices: ASKS_CHOICES,
        ask: (p) =>
          Effect.succeed(
            Option.some({
              subject: p.subject.repeat(p.repeat ?? 1),
              ...(p.subjectLabel === undefined ? {} : { subjectLabel: p.subjectLabel }),
              heading: p.heading ?? "Asks",
              message: p.message ?? "Go?",
              choices: ["go"] as const,
            }),
          ),
      },
      run: (p, input) => note(p.label)(input),
      instruction: () => [],
    }),
  }
}

const commandsFor = (engine: Engine["Service"], session: SessionId) => {
  const target = (block: string) => ({ session, block: blockId(block) })
  return {
    set: (block: string, values: Readonly<Record<string, FieldValue>>) =>
      engine.setValues({ ...target(block), values }),
    viewData: (block: string) =>
      Effect.map(engine.getBlock(target(block)), (view) =>
        view.class === "credential" ? undefined : view.viewData,
      ),
    run: (block: string) =>
      Effect.gen(function* () {
        yield* engine.runBlock(target(block))
        const done = yield* engine.waitForBlock({ ...target(block), timeoutMillis: 5000 })
        return statusOf(done.block)
      }),
    ask: (block: string, choice?: string, subject?: string) =>
      engine.runBlock({
        ...target(block),
        ...(choice === undefined
          ? {}
          : {
              answer:
                subject === undefined ? { choice, ahead: true as const } : { choice, subject },
            }),
      }),
    view: (block: string) => engine.getBlock(target(block)),
    wait: (block: string, timeoutMillis = 5000) =>
      engine.waitForBlock({ ...target(block), timeoutMillis }),
    cancel: (block: string, subject?: string) =>
      engine.cancelBlock({
        ...target(block),
        ...(subject === undefined ? {} : { subject }),
      }),
    resolve: (approval: ApprovalId, approve: boolean) =>
      engine.resolveApproval({ session, approval, approve }),
    confirm: (block: string) => engine.confirmValues(target(block)),
    reset: (block: string) => engine.resetBlock(target(block)),
    reload: Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read")),
    changeSettings: (changes: SettingsChange) =>
      Effect.gen(function* () {
        return yield* (yield* SettingsStore).change(changes)
      }),
    events: Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (page) => page.events),
  }
}

export type RootsSession = ReturnType<typeof commandsFor> & {
  readonly working: string
  readonly seen: Seen
}

export type UseRootsSession<A, E> = (
  rb: RootsSession,
) => Effect.Effect<A, E, Engine | RunbookReloads | Caller | SettingsStore>

export const withRootsSession = <A, E>(
  setup: {
    readonly file: string
    readonly workingFolders: string
    readonly fileSystem: Layer.Layer<FileSystem>
    readonly git?: Partial<GitClientShape>
    readonly cloning?: Effect.Effect<void>
    readonly settings?: SettingsChange
    readonly blocks?: Registry
  },
  use: UseRootsSession<A, E>,
): Promise<A> => {
  const seen: Seen = new Map()
  return Effect.runPromise(
    Effect.gen(function* () {
      const engine = yield* Engine
      const opened = yield* engine.openSession({ path: setup.file })
      if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
      const { session, trust } = opened.session
      yield* engine.trustSession({ session, hash: trust.hash })
      return yield* use({
        ...commandsFor(engine, session),
        working: path.join(setup.workingFolders, session),
        seen,
      })
    }).pipe(
      Effect.provide(
        Engine.layer({
          registry: { ...rootsRegistry(seen, setup.cloning ?? Effect.void), ...setup.blocks },
          appVersion: "0.31.0",
          workingFolders: setup.workingFolders,
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore(setup.settings)),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient(setup.git)),
      Effect.provide(testSessionStore()),
      Effect.provide(setup.fileSystem),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )
}
