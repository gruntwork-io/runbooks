/**
 * For the tests of the roots the engine sets, in the core and against the
 * real filesystem: two toy tasks, and a trusted session to run them in.
 * `Touch` names one path, in the root its props say. `Clone` makes a
 * repository where its `localPath` field says, as GitClone does, and with
 * `fresh` makes that folder anew (`makesRepository`), as GitClone's clone
 * does: a run told to delete the folder deletes it, as GitClone's Delete &
 * Clone does. Each notes its latest run's input, by its `label` prop.
 */
import path from "node:path"
import { Effect, type Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  type ExistingFolderChoice,
  Root,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { Engine } from "../engine/engine.ts"
import { type ApprovalId, Caller, type SessionId, type SettingsChange } from "../engine/protocol.ts"
import { SettingsStore } from "../engine/settings.ts"
import { FileSystem } from "../services/FileSystem.ts"
import type { GitClientShape } from "../services/GitClient.ts"
import { testCredentialProviders } from "./TestCredentialProviders.ts"
import { testSettingsStore } from "./TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "./TestLayer.ts"
import { testSessionStore } from "./TestSessionStore.ts"
import { TOY_REGISTRY, toyFormSpec } from "./toyRegistry.ts"

const blockId = Schema.decodeSync(BlockId)

/** The input of each block's latest run, by its label. */
type Seen = Map<string, TaskInput<string>>

const rootsRegistry = (seen: Seen, cloning: Effect.Effect<void>) => {
  const note = (label: string) => (input: TaskInput<string>) =>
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
      plugins: [],
    }),
    Clone: defineTask({
      name: "Clone",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({
        label: Schema.String,
        localPath: Schema.optionalKey(Schema.String),
        fresh: Schema.optionalKey(Schema.Boolean),
        /** The branch its run says it checked out (`CheckedOut`); none unless given. */
        branch: Schema.optionalKey(Schema.String),
      }),
      children: { kind: "none" },
      references: {},
      runbookFiles: () => [],
      provides: ["run", "repository"],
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
      makesRepository: (p) => p.fresh === true,
      run: (p, input) =>
        Stream.concat(
          Stream.concat(
            Stream.fromEffectDrain(
              Effect.gen(function* () {
                const target = input.paths["target"]
                if (target !== undefined && Option.contains(input.existingFolder, "delete"))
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
      plugins: [],
    }),
  }
}

const commandsFor = (engine: Engine["Service"], session: SessionId) => {
  const target = (block: string) => ({ session, block: blockId(block) })
  return {
    set: (block: string, values: Readonly<Record<string, FieldValue>>) =>
      engine.setValues({ ...target(block), values }),
    /** A form's folders, as its view has them now. */
    folders: (block: string) => Effect.map(engine.getBlock(target(block)), (view) => view.folders),
    /** The block's status once its run ends. */
    run: (block: string) =>
      Effect.gen(function* () {
        yield* engine.runBlock(target(block))
        const done = yield* engine.waitForBlock({ ...target(block), timeoutMillis: 5000 })
        return done.block.status
      }),
    /**
     * What RunBlock answers, saying what to do with an existing folder if
     * `choice` is given: about the folder at `folder`, as a window answers
     * the question it shows, or else ahead, as the test CLI does.
     */
    ask: (block: string, choice?: ExistingFolderChoice, folder?: string) =>
      engine.runBlock({
        ...target(block),
        ...(choice === undefined
          ? {}
          : {
              existingFolder:
                folder === undefined ? { choice, ahead: true as const } : { choice, path: folder },
            }),
      }),
    /** The block as it is now. */
    view: (block: string) => engine.getBlock(target(block)),
    /** The block once it is not running or waiting, or after `timeoutMillis`. */
    wait: (block: string, timeoutMillis = 5000) =>
      engine.waitForBlock({ ...target(block), timeoutMillis }),
    /** CancelBlock, for the question about the folder at `folder` only if given, as a window's Cancel on it is. */
    cancel: (block: string, folder?: string) =>
      engine.cancelBlock({
        ...target(block),
        ...(folder === undefined ? {} : { existingFolder: folder }),
      }),
    /** Answers an approval, as the person. */
    resolve: (approval: ApprovalId, approve: boolean) =>
      engine.resolveApproval({ session, approval, approve }),
    /** Accepts the block's form as shown, as an agent's review does. */
    confirm: (block: string) => engine.confirmValues(target(block)),
    reset: (block: string) => engine.resetBlock(target(block)),
    /** Reads the runbook again from its file, as a watch mode that reloads does. */
    reload: engine.reloadRunbook(session, "read"),
    /** Changes the settings, as the person does in the app. */
    changeSettings: (changes: SettingsChange) =>
      Effect.gen(function* () {
        return yield* (yield* SettingsStore).change(changes)
      }),
    /** The session's events so far. */
    events: Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (page) => page.events),
  }
}

export type RootsSession = ReturnType<typeof commandsFor> & {
  /** The session's working folder, as the engine should set it. */
  readonly working: string
  readonly seen: Seen
}

/** What a test does with its session. */
export type UseRootsSession<A, E> = (
  rb: RootsSession,
) => Effect.Effect<A, E, Engine | Caller | SettingsStore>

/** Opens the runbook at `file`, trusts it, and gives `use` its commands. */
export const withRootsSession = <A, E>(
  setup: {
    readonly file: string
    readonly workingFolders: string
    readonly fileSystem: Layer.Layer<FileSystem>
    /** What git says of a repository, where a test asks it. */
    readonly git?: Partial<GitClientShape>
    /** What each `Clone` run does before it ends, to hold it running: nothing unless given. */
    readonly cloning?: Effect.Effect<void>
    /** The settings the engine starts with: agent access, for one. */
    readonly settings?: SettingsChange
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
          registry: rootsRegistry(seen, setup.cloning ?? Effect.void),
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
