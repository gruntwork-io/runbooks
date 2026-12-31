import {
  type EarlierChanges,
  type GitCredentialRef,
  type RenderedOutput,
  type RepositoryRef,
  type TaskError,
  TaskFailed,
  type TaskInput,
  type TaskReads,
} from "@runbooks/blocks-core/contract"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import {
  Cause,
  Data,
  type Duration,
  Effect,
  Exit,
  Option,
  Schema,
  Scope,
  Stream,
  Struct,
} from "effect"
import { fitPlan } from "../../domain/plan/summary.ts"
import { type EnvSource, withReserved } from "../env.ts"
import {
  cutIn,
  keptAfter,
  NOTHING_KEPT,
  outputOf,
  ownedAfter,
  ownedIn,
  type Owning,
  wasCut,
  type Written,
} from "../nextFiles.ts"
import { repositoryPathOf } from "../nodeReads.ts"
import { LIMITS } from "../protocol.ts"
import type { RunRoots } from "../roots.ts"
import type { Accepts, Run, Runnable, Runner, TaskOf } from "../session.ts"
import type { RunsHost } from "../sessionRuns.ts"
import type { RunEvents } from "./events.ts"
import type { RunRecords } from "./records.ts"
import type { RunEnvBuilt, RunEnvs } from "./runEnv.ts"

const LOG_FLUSH_INTERVAL: Duration.Input = "250 millis"

const repoFiles = (at: RunRoots): { readonly REPO_FILES?: string } =>
  Option.match(at.repository, { onNone: () => ({}), onSome: (ref) => ({ REPO_FILES: ref.path }) })

interface Referenced {
  readonly repository?: RepositoryRef
  readonly gitCredential?: GitCredentialRef
}

const taskInput = (
  at: RunRoots,
  reads: TaskReads,
  { env, envSources }: RunEnvBuilt,
  paths: Readonly<Record<string, string>>,
  gitCredential: Option.Option<GitCredentialRef>,
  answer: string | undefined,
  rendered: RenderedOutput | undefined,
  earlierFindings: Schema.Json | undefined,
  earlierChanges: EarlierChanges | undefined,
): TaskInput<string, string, Referenced> => ({
  ...reads,
  env,
  cwd: Option.match(at.repository, { onNone: () => at.roots.working, onSome: (ref) => ref.path }),
  roots: at.roots,
  paths,
  ...Option.match(at.repository, { onNone: () => ({}), onSome: (repository) => ({ repository }) }),
  ...Option.match(gitCredential, {
    onNone: () => ({}),
    onSome: (credential) => ({ gitCredential: credential }),
  }),
  envSources,
  answer: Option.fromUndefinedOr(answer),
  ...(rendered === undefined ? {} : { rendered }),
  ...(earlierFindings === undefined ? {} : { findings: earlierFindings }),
  ...(earlierChanges === undefined ? {} : { earlierChanges }),
})

export const repositoryFolderOf = (
  paths: Readonly<Record<string, string>>,
  repositoryPath: string | undefined,
  named: Option.Option<RepositoryRef>,
): string | undefined =>
  repositoryPath === undefined ? Option.getOrUndefined(named)?.path : paths[repositoryPath]

const planIsRead = (ran: Exit.Exit<unknown, TaskError>): boolean =>
  Exit.isSuccess(ran) ||
  Option.exists(
    Cause.findErrorOption(ran.cause),
    (error) => error._tag === "TaskFailed" || error._tag === "TaskTimedOut",
  )

class BlockRenderFailed extends Data.TaggedError("BlockRenderFailed")<{
  readonly failure: TaskError
}> {}

const neverStarted = (error: TaskError | BlockRenderFailed): TaskError => {
  if (error._tag === "BlockRenderFailed") return error.failure
  return error._tag === "TaskFailed" && error.neverStarted === undefined
    ? new TaskFailed({
        ...Struct.pick(error, ["exitCode", "verdict", "credential"]),
        message: error.message,
        neverStarted: { why: "other" },
      })
    : error
}

interface RunTaskHost
  extends
    Pick<RunsHost, "rendersFolder" | "updateRunning" | "settleKeptElsewhere">,
    Pick<RunsHost, "earlierChangesOf">,
    Pick<RunRecords, "turnSeed">,
    Pick<RunEvents, "flush" | "record" | "recordWrote" | "recordCopied" | "finish">,
    Pick<RunEnvs, "gitCredentialFor" | "runEnv"> {}

export interface RunTask {
  readonly task: (
    run: Run,
    runnable: Runnable,
    runScope: Scope.Closeable,
    at: RunRoots,
    reads: TaskReads,
    sensitive: ReadonlySet<string>,
    sources: ReadonlyArray<EnvSource>,
    runner: Runner,
    answer: string | undefined,
    fails: TaskFailed | undefined,
    rendering: {
      readonly written: Written | undefined
      readonly accepts: Accepts | undefined
    },
    earlierFindings: Schema.Json | undefined,
  ) => Effect.Effect<void, TaskError>
}

export const makeRunTask = (host: RunTaskHost): RunTask => {
  const { rendersFolder, updateRunning, settleKeptElsewhere, turnSeed, gitCredentialFor, runEnv } =
    host
  const { flush, record, recordWrote, recordCopied, finish, earlierChangesOf } = host

  const task = (
    run: Run,
    runnable: Runnable,
    runScope: Scope.Closeable,
    at: RunRoots,
    reads: TaskReads,
    sensitive: ReadonlySet<string>,
    sources: ReadonlyArray<EnvSource>,
    runner: Runner,
    answer: string | undefined,
    fails: TaskFailed | undefined,
    rendering: {
      readonly written: Written | undefined
      readonly accepts: Accepts | undefined
    },
    earlierFindings: Schema.Json | undefined,
  ) => {
    const flushEvery = Effect.forever(
      Effect.andThen(
        Effect.sleep(LOG_FLUSH_INTERVAL),
        updateRunning((emit) => flush(run, emit)),
      ),
    )
    const { block, props } = runnable.node
    const prepared = (held: Scope.Scope) =>
      Effect.gen(function* () {
        const built = yield* runEnv(run, runnable, sources, reads, sensitive)
        const repositoryBlock = run.slot.waits.find(
          ({ blocker }) => blocker.capability === "repository",
        )?.blocker.block
        if (repositoryBlock !== undefined && Option.isNone(at.repository))
          return yield* new TaskFailed({
            message: `The block ${repositoryBlock}, which this block names as its repository, made no repository, so nothing of this block's ran.`,
          })
        const gitCredential = yield* gitCredentialFor(run.slot)
        const named = block.paths?.(props, reads.values) ?? {}
        const repositoryPath = repositoryPathOf(block)
        const paths = yield* runner.resolve(at, named, repositoryPath)
        if (repositoryPath !== undefined && run.state._tag === "Running")
          run.state.repository = Option.fromUndefinedOr(paths[repositoryPath])
        const folder = repositoryFolderOf(paths, repositoryPath, at.repository)
        run.repositoryFolder = folder
        const files = block.effects.includes("process")
          ? yield* Scope.provide(runner.makeRunFiles, held)
          : undefined
        const writing =
          block.renderOutput === undefined
            ? undefined
            : yield* renderedFor(block, props, reads, paths, rendering, held, runner, run)
        const input = taskInput(
          at,
          reads,
          files === undefined
            ? built
            : { ...built, env: withReserved(built.env, { ...files, ...repoFiles(at) }) },
          paths,
          gitCredential,
          answer,
          writing?.rendered,
          earlierFindings,
          folder === undefined ? undefined : earlierChangesOf(folder),
        )
        return { files, writing, input }
      }).pipe(Effect.mapError(neverStarted))
    return Effect.scopedWith((held) =>
      Effect.gen(function* () {
        if (fails !== undefined) return yield* fails
        yield* Effect.forkChild(flushEvery)
        const { files, writing, input } = yield* prepared(held)
        const ran = yield* Effect.exit(
          Stream.runForEachArray(runner.start(block, props, input, held), (batch) =>
            record(run, runnable, batch),
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (writing === undefined) return
                const before = run.written
                run.written = writing.written
                settleKeptElsewhere(run.slot.index, before, writing.written.output)
              }),
            ),
          ),
        )
        if (files !== undefined && planIsRead(ran)) {
          const plan = yield* runner.readPlan(files)
          run.plan = Option.match(plan, {
            onNone: () => undefined,
            onSome: (summary) => ({ summary: fitPlan(summary, LIMITS.maxPlanChars) }),
          })
        }
        yield* ran
        if (files !== undefined) {
          const wrote = yield* runner.readRunFiles(files)
          const copied = yield* runner
            .copyGenerated(files.GENERATED_FILES, at.roots.generated)
            .pipe(
              Effect.catchTag("CopyFailed", ({ failure, copied: some }) =>
                Effect.andThen(recordCopied(run, some), Effect.fail(failure)),
              ),
            )
          yield* recordWrote(run, runnable, wrote)
          yield* recordCopied(run, copied)
        }
      }),
    ).pipe(
      Effect.onExit((exit) => Effect.andThen(finish(run, exit), Scope.close(runScope, Exit.void))),
    )
  }

  const renderedFor = (
    block: TaskOf<AnyBlock>,
    props: unknown,
    reads: TaskReads,
    paths: Readonly<Record<string, string>>,
    rendering: {
      readonly written: Written | undefined
      readonly accepts: Accepts | undefined
    },
    held: Scope.Scope,
    runner: Runner,
    run: Run,
  ): Effect.Effect<
    { readonly rendered: RenderedOutput; readonly written: Owning },
    TaskError | BlockRenderFailed
  > =>
    Effect.gen(function* () {
      const { accepts } = rendering
      if (accepts !== undefined) {
        const { kept } = accepts
        const { left } = accepts
        const writes = (at: string) => !left.has(at)
        return {
          rendered: {
            folder: kept.folder,
            files: kept.read.writes.filter(writes),
            removed: kept.read.removed.filter(writes),
          },
          written: {
            output: kept.output,
            files: ownedAfter(kept.owned, kept.read, left),
            kept: keptAfter(accepts.keeps, left),
            ...(left.size > 0 && kept.cut === true ? { cut: true as const } : {}),
          },
        }
      }
      const output = yield* outputOf(paths)
      const owned = ownedIn(rendering.written, output)
      const cut = cutIn(rendering.written, output)
      turnSeed(run.slot.index, rendering.written, {
        output,
        files: owned,
        kept: NOTHING_KEPT,
        ...cut,
      })
      const folder = yield* Scope.provide(runner.makeRenderFolder(rendersFolder), held)
      yield* runner
        .renderOutput(block, props, reads, folder)
        .pipe(Effect.mapError((failure) => new BlockRenderFailed({ failure })))
      const read = yield* runner.readNextFiles(
        folder,
        output,
        owned,
        wasCut(rendering.written, output),
      )
      const files = [...new Set([...read.rendered.keys(), ...read.writes])]
      const keeps = (at: string) =>
        read.edited.includes(at) &&
        files.some((file) => file.startsWith(`${at}/`) || at.startsWith(`${file}/`))
      return {
        rendered: { folder, files, removed: read.removed.filter((at) => !keeps(at)) },
        written: { output, files: ownedAfter(owned, read, new Set()), kept: NOTHING_KEPT },
      }
    })

  return { task }
}
