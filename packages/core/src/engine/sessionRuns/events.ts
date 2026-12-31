import {
  type Notice,
  TaskCancelled,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import { finishesSessionWith } from "@runbooks/blocks-core/status"
import {
  Array as Arr,
  Cause,
  DateTime,
  Effect,
  Exit,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect"
import { cutText } from "../../cut-text.ts"
import { said, saidPath } from "../../domain/boilerplate/said.ts"
import { bugInRunbooksError } from "../../errors/bug.ts"
import type { PathNotRead } from "../env.ts"
import { hold, outputsView } from "../held.ts"
import { type EngineEvent, type FileChange, LIMITS, type LogLine } from "../protocol.ts"
import type { Copied, RunWrote } from "../runFiles.ts"
import type { Run, Runnable, RunState, Slot, TaskOf } from "../session.ts"
import type { RunsHost } from "../sessionRuns.ts"
import { batches, type WindowBounds } from "../window.ts"
import type { RunRecords } from "./records.ts"
import type { RunResets } from "./reset.ts"

const cutNote = (cut: number): string =>
  ` … [Runbooks cut the rest of this line: ${cut} characters]`

const CUT_LINE_KEEPS = LIMITS.maxLogLineLength - cutNote(Number.MAX_SAFE_INTEGER).length

function logLine(at: DateTime.Utc, stream: LogLine["stream"], text: string, cut = 0): LogLine {
  if (cut === 0 && text.length <= LIMITS.maxLogLineLength) return { stream, text, at }
  const start = cutText(text, CUT_LINE_KEEPS)
  return { stream, text: start + cutNote(cut + text.length - start.length), at }
}

const lineChars = (line: LogLine) => JSON.stringify(line).length

export const RUN_LOG: WindowBounds<LogLine> = {
  items: LIMITS.maxRunLogLines,
  chars: LIMITS.maxRunLogChars,
  charsOf: (line) => line.text.length,
}

const exitCodeNotWhole = (exitCode: number): TaskFailed =>
  new TaskFailed({
    message: bugInRunbooksError(
      `a block ended its run with the exit code ${exitCode}, which is not a whole number`,
    ).message,
  })

type Running = Extract<RunState, { readonly _tag: "Running" }>

const warnedAfter = (before: Running["warned"], optional?: true): Running["warned"] =>
  optional && before !== "unmarked" ? "optional" : "unmarked"

const pathNotReadNotice = ({ message }: PathNotRead): Notice => ({
  heading: "The run used the PATH from before",
  message,
})

export const unlistedIf = (slot: Slot): { readonly unlisted?: true } =>
  Option.exists(slot.runnable, ({ listsRepository }) => !listsRepository) ? { unlisted: true } : {}

function taskErrorOf(cause: Cause.Cause<TaskError>): TaskError {
  const error = Cause.findErrorOption(cause)
  if (Option.isSome(error)) return error.value
  if (Cause.hasInterruptsOnly(cause)) return new TaskCancelled({})
  const defect = Cause.squash(cause)
  return new TaskFailed({
    message: `The block stopped with an unexpected error: ${defect instanceof Error ? defect.message : String(defect)}`,
  })
}

export function keptFindings(
  block: TaskOf<AnyBlock>,
  findings: unknown,
): Result.Result<Schema.Json, string> {
  const schema = block.findings
  if (schema === undefined)
    return Result.fail(
      "Runbooks did not keep what the run found: its block declares no findings. This is a bug in Runbooks, not in the runbook.",
    )
  const encoded = Result.flatMap(Schema.encodeUnknownResult(schema)(findings), (json) =>
    Schema.decodeUnknownResult(Schema.Json)(json),
  )
  if (Result.isFailure(encoded))
    return Result.fail(
      `Runbooks did not keep what the run found: its block could not encode it (${encoded.failure.message.replace(/\s+/g, " ")}). This is a bug in Runbooks, not in the runbook.`,
    )
  const chars = JSON.stringify(encoded.success).length
  return chars > LIMITS.maxFindingsChars
    ? Result.fail(
        `Runbooks did not keep what the run found for the block's view: it is ${chars} characters as JSON, over the limit of ${LIMITS.maxFindingsChars}.`,
      )
    : Result.succeed(encoded.success)
}

interface RunEventsHost
  extends
    Pick<RunsHost, "runAt" | "update" | "updateRunning" | "finishBy" | "repositoryRunOf">,
    Pick<RunsHost, "keepEarlierChanges">,
    Pick<RunRecords, "isCurrent" | "holderOf" | "postNotice">,
    Pick<RunResets, "resetRun"> {}

export interface RunEvents {
  readonly flush: (run: Run, emit: (event: EngineEvent) => void) => void
  readonly logRestored: (slot: Slot, emit: (event: EngineEvent) => void) => void
  readonly sayPathNotRead: (run: Run, why: PathNotRead) => Effect.Effect<void>
  readonly record: (
    run: Run,
    runnable: Runnable,
    batch: ReadonlyArray<TaskEvent<string, unknown>>,
  ) => Effect.Effect<void>
  readonly recordWrote: (run: Run, runnable: Runnable, wrote: RunWrote) => Effect.Effect<void>
  readonly recordCopied: (run: Run, copied: Copied) => Effect.Effect<void>
  readonly finish: (run: Run, exit: Exit.Exit<void, TaskError>) => Effect.Effect<void>
}

export const makeRunEvents = (host: RunEventsHost): RunEvents => {
  const { runAt, update, updateRunning, finishBy, repositoryRunOf } = host
  const { isCurrent, holderOf, postNotice, resetRun, keepEarlierChanges } = host

  const sayPathNotRead = (run: Run, why: PathNotRead) =>
    update((emit, at) => {
      if (run.state._tag !== "Running") return
      run.log.push([logLine(at, "stderr", `${why.message} The run used the PATH from before.`)])
      const holder = holderOf(run)
      if (holder !== undefined) postNotice(holder, pathNotReadNotice(why), emit)
    })

  /** Logs the run's lines not yet sent. */
  const flush = (run: Run, emit: (event: EngineEvent) => void) => {
    const start = Math.max(run.flushed, run.log.start())
    const lines = run.log.slice(start)
    run.flushed = run.log.end()
    if (!isCurrent(run)) return
    for (const [at, batch] of batches(lines, lineChars, LIMITS.maxLogBatchChars))
      emit({ _tag: "LogLines", block: run.slot.id, run: run.id, offset: start + at, lines: batch })
  }

  const logRestored = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const run = runAt(slot.index)
    if (run === undefined) return
    flush(run, emit)
    if (run.state._tag === "Done")
      emit({ _tag: "OutputsPublished", block: slot.id, outputs: outputsView(run.state.outputs) })
  }

  const holdOutput = (
    state: Running,
    runnable: Runnable,
    key: string,
    value: string,
    marked: boolean,
    lines: LogLine[],
    at: DateTime.Utc,
  ) => {
    const decl = Object.hasOwn(runnable.outputs, key) ? runnable.outputs[key] : undefined
    if (decl === undefined)
      lines.push(
        logLine(at, "stderr", `Output "${said(key)}" was dropped: the block does not declare it.`),
      )
    else state.outputs.set(key, hold(decl.sensitive || marked, value))
  }

  const recordWrote = (run: Run, runnable: Runnable, wrote: RunWrote) =>
    update((_, at) => {
      const state = run.state
      if (state._tag !== "Running") return
      const lines: LogLine[] = []
      for (const [key, { value, marked }] of wrote.outputs)
        holdOutput(state, runnable, key, Redacted.value(value), marked, lines, at)
      for (const [name, value] of wrote.env) state.env.set(name, value)
      run.log.push(lines)
    })

  const leaveRepositoryOn = (run: Run, branch: string) =>
    update(() => {
      const owner = repositoryRunOf(run.slot)
      if (run.state._tag !== "Running" || owner?.state._tag !== "Done") return
      if (Option.isSome(owner.state.repository))
        owner.state = { ...owner.state, checkedOut: Option.some(branch) }
    })

  const record = (
    run: Run,
    runnable: Runnable,
    batch: ReadonlyArray<TaskEvent<string, unknown>>,
  ) => {
    const left = Arr.findLast(batch, (event) =>
      event._tag === "CheckedOut" ? Option.some(event.branch) : Option.none(),
    )
    return Effect.andThen(
      recordRunning(run, runnable, batch),
      runnable.node.block.repository === undefined && Option.isSome(left)
        ? leaveRepositoryOn(run, left.value)
        : Effect.void,
    )
  }

  const recordRunning = (
    run: Run,
    runnable: Runnable,
    batch: ReadonlyArray<TaskEvent<string, unknown>>,
  ) =>
    updateRunning((emit, at) => {
      const state = run.state
      if (state._tag !== "Running") return
      const lines: LogLine[] = []
      const files: FileChange[] = []
      for (const event of batch) {
        switch (event._tag) {
          case "Log":
            lines.push(logLine(at, event.stream, event.line, event.cut))
            break
          case "Output":
            holdOutput(state, runnable, event.key, event.value, false, lines, at)
            break
          case "File":
            files.push({ path: event.path, change: event.change })
            break
          case "Warning":
            state.warned = warnedAfter(state.warned, event.optional)
            lines.push(logLine(at, "stderr", event.message))
            break
          case "ExitWarning":
            state.warned = "unmarked"
            state.exitCode = event.exitCode
            break
          case "Findings": {
            const kept = keptFindings(runnable.node.block, event.findings)
            run.findings = Result.getOrUndefined(kept)
            if (Result.isFailure(kept)) lines.push(logLine(at, "stderr", kept.failure))
            break
          }
          case "CheckedOut":
            if (runnable.node.block.repository !== undefined)
              state.branch = Option.some(event.branch)
            break
          case "EarlierChanges":
            if (run.repositoryFolder !== undefined)
              keepEarlierChanges(run.repositoryFolder, {
                files: event.files,
                ...(event.more && { more: event.more }),
              })
            break
        }
      }
      run.log.push(lines)
      touched(run, files, emit)
    })

  const touched = (
    run: Run,
    changes: ReadonlyArray<FileChange>,
    emit: (event: EngineEvent) => void,
  ) => {
    const listed = changes.filter(({ path: file, change }) => {
      if (!run.files.has(file) && run.files.size >= LIMITS.maxRunFiles) {
        run.filesTruncated = true
        return false
      }
      run.files.set(file, change)
      return true
    })
    if (listed.length > 0 && isCurrent(run))
      emit({ _tag: "FilesChanged", block: run.slot.id, files: listed })
  }

  const recordCopied = (run: Run, { changes, truncated, links }: Copied) =>
    update((emit, at) => {
      if (run.state._tag !== "Running") return
      if (truncated) run.filesTruncated = true
      run.log.push(
        links.map((link) =>
          logLine(
            at,
            "stderr",
            `Runbooks did not copy ${saidPath(link)} from $GENERATED_FILES: it is a symbolic link.`,
          ),
        ),
      )
      touched(run, changes, emit)
    })

  const finish = (run: Run, exit: Exit.Exit<void, TaskError>) =>
    update((emit, at) => {
      const state = run.state
      if (state._tag !== "Running") return
      flush(run, emit)
      const ended =
        Exit.isSuccess(exit) &&
        state.exitCode !== undefined &&
        !Number.isSafeInteger(state.exitCode)
          ? Exit.fail(exitCodeNotWhole(state.exitCode))
          : exit
      if (Exit.isSuccess(ended)) {
        const outcome = state.warned ? "warning" : "success"
        if (finishesSessionWith(outcome)) finishBy(run.slot, at)
        run.state = {
          _tag: "Done",
          outcome,
          ...(state.exitCode === undefined ? {} : { exitCode: state.exitCode }),
          ...(state.warned === "optional" && { optional: true }),
          outputs: state.outputs,
          env: state.env,
          repository: Option.map(state.repository, (folder) => ({
            block: run.slot.id,
            path: folder,
            remoteUrl: Option.none(),
            branch: state.branch,
            ...unlistedIf(run.slot),
          })),
          checkedOut: Option.none(),
        }
        run.fromEarlierRun = false
        if (isCurrent(run))
          emit({
            _tag: "OutputsPublished",
            block: run.slot.id,
            outputs: outputsView(state.outputs),
          })
      } else {
        const error = taskErrorOf(ended.cause)
        const kept = error._tag === "TaskCancelled" ? state.kept : Option.none()
        run.state = { _tag: "Failed", error, kept }
        run.fromEarlierRun &&= Option.isSome(kept)
        if (Option.isSome(kept) && isCurrent(run))
          emit({ _tag: "OutputsPublished", block: run.slot.id, outputs: outputsView(kept.value) })
      }
      if (state.resets && isCurrent(run)) resetRun(run.slot, emit)
    }, run.origin)

  return { flush, logRestored, sayPathNotRead, record, recordWrote, recordCopied, finish }
}
