/**
 * One runbook's tests, run by the engine through the in-process client, as
 * the app runs them. Each test case gets an engine of its own over a
 * temporary folder, which holds the session's working folder and its
 * credential state and is removed when the test case ends, however it ends.
 *
 * A test case draws its fuzz inputs (`fuzz.ts`), opens the runbook, trusts
 * it, enters its inputs, then runs each step in order: a task or form
 * through `RunBlock`, a credential by waiting for its state, a display
 * block by its configuration. The first step that does not end as it
 * expects ends the test case, as today.
 *
 * A runbook with configuration errors fails, before any block runs, each
 * test case that has no `config_error` step for the block an error is in. A
 * `config_error` step expects the errors of the block it names and of no
 * other; a case with none left is judged by its steps.
 *
 * The caller is a person (`Origin` "person"): the person running
 * `runbooks test` chose these runbooks on the command line, which is how the
 * CLI trusts a runbook, and only a person may trust one.
 */
import path from "node:path"
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Random,
  Redacted,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect"
import type { Rpc } from "effect/rpc"
import { BlockId, type ShowCondition } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import type { Registry, ServicesOf } from "@runbooks/blocks-core/registry"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import type { BlockNode, RunbookDocument } from "@runbooks/core/document/document"
import { blockName } from "@runbooks/core/document/graph"
import {
  type ConditionReads,
  conditionHolds,
  describeShowCondition,
  enclosingConditions,
  endingOf,
} from "@runbooks/core/document/showCondition"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type BlockView,
  type EngineClient,
  type EngineCommand,
  type EngineEvent,
  type EventEnvelope,
  Forbidden,
  LIMITS,
  type LogLine,
  type LogPage,
  type OutputView,
  type RunId,
  type SessionId,
} from "@runbooks/core/protocol"
import type { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { GitClient } from "@runbooks/core/services/GitClient"
import { errorMessage } from "@runbooks/core/errors/message"
import { secretValues } from "@runbooks/core/domain/vcs/redact"
import { cutText } from "@runbooks/core/cut-text"
import { providerWords, whyUnreached } from "@runbooks/core/credential/lifecycle"
import {
  markedInvisible,
  markedKeepingColour,
  markedOneLine,
} from "@runbooks/core/document/invisible"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NoSavedSessions } from "@runbooks/core/sessionStore"
import type { AtOnce } from "./atOnce.ts"
import type { AssertionReport, ExpectedStatus, StepReport, TestCaseReport } from "./contract.ts"
import {
  type DocumentErrors,
  documentErrors,
  failedOnErrors,
  kindsOf,
  type MisconfiguredBlock,
} from "./documentErrors.ts"

type AssertionResult = typeof AssertionReport.Type
import { fuzzValue } from "./fuzz.ts"
import { DefaultSettings } from "./testIsolation.ts"
import {
  type Assertion,
  DEFAULT_EXPECT,
  expandEnvValue,
  isFuzzInput,
  type Step,
  type Target,
  type TestCase,
  type TestFile,
} from "./testFile.ts"

/** What a test case needs, however its session is opened. */
interface CaseOptions<R extends Registry> {
  readonly registry: R
  /** Report each step's log, whether it passed or not. */
  readonly verbose: boolean
  /** Completes on the first Ctrl-C or SIGTERM. */
  readonly stop: Deferred.Deferred<void>
  /** What fuzz inputs are drawn from. */
  readonly fuzzSeed: string
  /** With `verbose`, where each log line goes as it arrives: stderr. */
  readonly log: (line: string) => Effect.Effect<void>
}

interface RunOptions<R extends Registry> extends CaseOptions<R> {
  readonly appVersion: string
  /** The environment `runbooks test` was started with. Each test case's `env` goes on top. */
  readonly env: Readonly<Record<string, string>>
  /** What each test case's credential blocks sign in with. */
  readonly credentialProviders: Layer.Layer<CredentialProviders, never, FileSystem>
  /** Where a second Ctrl-C or SIGTERM finds the folder each test case runs in. */
  readonly atOnce?: AtOnce | undefined
}

/** The commands a test case sends once its session is open and trusted: each one an agent may send too. */
type CaseCommand =
  | "GetDocument"
  | "SetValues"
  | "RunBlock"
  | "WaitForBlock"
  | "CancelBlock"
  | "GetBlock"
  | "GetOutputs"
  | "ActOnCredential"
  | "ReadEvents"

type CommandOf<Tag extends EngineCommand["_tag"]> = Rpc.ExtractTag<EngineCommand, Tag>

/** Why a command got no answer from the engine: its transport's failure, or a middleware's refusal. */
interface Undelivered {
  readonly _tag: string
}

/** The engine's refusal of a command to the caller's origin, as against a transport's failure. */
const isForbidden = Schema.is(Forbidden)

/** How a test case sends each of its commands, and gets the engine's answer. */
export type CaseClient = {
  readonly [Tag in CaseCommand]: (
    payload: Rpc.PayloadConstructor<CommandOf<Tag>>,
  ) => Effect.Effect<Rpc.Success<CommandOf<Tag>>, Rpc.Error<CommandOf<Tag>> | Undelivered>
}

/** The commands `--verbose`'s log sends besides `Events`, which it follows. */
type LogCommand = "GetSession" | "GetBlock" | "CloseSession"

/** How `--verbose`'s log follows a test case's session and closes it, and gets the engine's answers. */
export type LogClient = {
  readonly [Tag in LogCommand]: (
    payload: Rpc.PayloadConstructor<CommandOf<Tag>>,
  ) => Effect.Effect<Rpc.Success<CommandOf<Tag>>, Rpc.Error<CommandOf<Tag>> | Undelivered>
} & {
  readonly Events: (
    payload: Rpc.PayloadConstructor<CommandOf<"Events">>,
  ) => Stream.Stream<EventEnvelope, Rpc.Error<CommandOf<"Events">> | Undelivered>
}

/** A test case's session, open and trusted. */
export interface CaseSession {
  readonly client: CaseClient
  readonly session: SessionId
  /** The session's `generated/` folder, where a file assertion's relative path resolves. */
  readonly generated: string
}

/**
 * Opens the runbook for one test case and trusts it, in an engine of its
 * own whose environment has `env` on top, and whose credential blocks look
 * under `envPrefixes` first, for as long as the scope lasts: the session,
 * or why it did not open.
 */
type OpenCase<E, R> = (
  env: Readonly<Record<string, string>>,
  envPrefixes: ReadonlyMap<BlockId, string>,
) => Effect.Effect<Result.Result<CaseSession, string>, E, R | Scope.Scope>

/** A runbook ready to test: its document, and its blocks as the test file binds them. */
export interface Loaded {
  readonly file: string
  /** How log lines name the runbook when several run at once. */
  readonly label: string
  readonly document: RunbookDocument
  readonly targets: ReadonlyMap<string, Target>
  readonly testFile: TestFile
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** A step's time limit when `settings.timeout` sets none: today's. */
const DEFAULT_TIMEOUT_MILLIS = 5 * 60 * 1000
/** How long a cancelled run has to end before the step reports it still running. */
const CANCEL_WAIT_MILLIS = 10_000
/** How long a credential block has to settle after the session is trusted. */
const CREDENTIAL_WAIT_MILLIS = 30_000
/** The log lines a step's report keeps: its last. */
const REPORTED_LOG_LINES = 200
/** The largest file a file assertion reads. */
const MAX_ASSERTED_FILE_BYTES = 1024 * 1024

const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const

/** `settings.timeout` in milliseconds. The schema has checked its form. */
function timeoutMillis(timeout: string | undefined): number {
  const match = timeout === undefined ? null : /^(\d+)(ms|s|m|h)$/u.exec(timeout)
  if (match === null) return DEFAULT_TIMEOUT_MILLIS
  return Number(match[1]) * UNITS[match[2] as keyof typeof UNITS]
}

// ---------------------------------------------------------------------------
// What this build does not run yet
// ---------------------------------------------------------------------------

/**
 * Why `runbooks test` cannot run the runbook's tests as the file asks, or
 * undefined. Each is a key the format has and the engine does not do yet;
 * a test that uses one fails, never passes without it.
 */
function notBuiltForFile(file: TestFile): string | undefined {
  const settings = file.settings ?? undefined
  if (settings?.use_temp_working_dir === false || settings?.working_dir !== undefined)
    return "settings.working_dir and use_temp_working_dir: false are not built yet: each test case runs in a temporary working folder of its own."
  if (settings?.output_path !== undefined && settings.output_path !== "generated")
    return "settings.output_path is not built yet: generated files go to generated/ in the working folder."
  return undefined
}

function notBuiltForCase(test: TestCase): string | undefined {
  const asserts = [
    ...(test.assertions ?? []),
    ...(test.steps ?? []).flatMap((s) => s.assertions ?? []),
  ]
  if (asserts.some((a) => a.type === "script"))
    return "script assertions are not built yet: runbooks test runs no command of its own."
  if ((test.cleanup ?? []).length > 0)
    return "cleanup is not built yet: runbooks test runs no command of its own."
  return undefined
}

// ---------------------------------------------------------------------------
// One step
// ---------------------------------------------------------------------------

const toBlockId = Schema.decodeSync(BlockId)
const isBlockId = Schema.is(Schema.NonEmptyString)
const decodeBlockId = Schema.decodeUnknownOption(BlockId)
/**
 * The values the test's inputs give each block, by its id, a fuzz input
 * drawn: or the first input whose fuzz settings draw nothing, and why. An
 * input left empty gives none.
 *
 * Each fuzz input draws from the run's seed with the runbook, as the
 * report shows its path, the test case and the input, so it draws the
 * same value whatever else runs, and runbooks and test cases with the same
 * inputs draw their own.
 */
const answersOf = (fuzzSeed: string, loaded: Loaded, test: TestCase) =>
  Effect.gen(function* () {
    const answers = new Map<string, Record<string, FieldValue>>()
    for (const [key, input] of Object.entries(test.inputs ?? {})) {
      if (input === null) continue
      const value = isFuzzInput(input)
        ? yield* fuzzValue(input.fuzz).pipe(
            Random.withSeed(JSON.stringify([fuzzSeed, loaded.label, test.name, key])),
            Effect.mapError(({ message }) => `inputs ${key}: ${message}`),
          )
        : input
      const dot = key.indexOf(".")
      const values = answers.get(key.slice(0, dot)) ?? {}
      values[key.slice(dot + 1)] = value
      answers.set(key.slice(0, dot), values)
    }
    return answers
  })

interface Ended {
  readonly actual: string
  readonly message?: string | undefined
  readonly exitCode?: number
  readonly view?: BlockView
}

/** What a blocked block waits for, after "Waiting for". */
function waitingFor(blocker: Blocker): string {
  switch (blocker._tag) {
    case "Untrusted":
      return "trust"
    case "WaitingFor":
      return blocker.block
    case "EmptyInput":
      return `a value for ${blocker.input} in ${blocker.block}`
    case "Exclusive":
      return `${blocker.block} to finish`
    case "TenantUnreachable":
      return `${blocker.block} to reach its ${blocker.role} tenant`
    default: {
      const unhandled: never = blocker
      throw new Error(`runbooks test has no words for the blocker ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * What a blocked block waits for, after "Waiting for", as `waitingFor` says
 * it, and for a sign-in that cannot reach a role's tenant, which tenant and
 * why, from the sign-in's row.
 */
const waitingWords = (s: Session, blocker: Blocker) =>
  Effect.gen(function* () {
    if (blocker._tag !== "TenantUnreachable") return waitingFor(blocker)
    const view = yield* s.client.GetBlock({ session: s.session, block: blocker.block })
    const state = view.class === "credential" ? view.credential : undefined
    const row =
      state?._tag === "Ready" ? state.reach?.find(({ role }) => role === blocker.role) : undefined
    const why = row === undefined ? undefined : whyUnreached(row.status)
    const said = row?.message === undefined ? "" : `: ${shown(row.message)}`
    return `${blocker.block} to reach the ${row?.label ?? blocker.role} tenant${why === undefined ? "" : `, ${why}`}${said}`
  })

/**
 * What a block's status says it did, as a step's `actual`. `errors` are its
 * configuration's (`Session.configErrors`). A display block has no status:
 * it ended well unless its configuration has errors.
 */
function endedAs(view: BlockView, errors: ReadonlyArray<string>): Ended {
  if (view.class === "display")
    return errors.length > 0
      ? { actual: "config_error", message: errors[0], view }
      : { actual: "success", view }
  return endedWith(view.status, view, errors)
}

/** What `status`, the status of the block `view` shows, says it did, as a step's `actual`. */
function endedWith(status: BlockStatus, view: BlockView, errors: ReadonlyArray<string>): Ended {
  switch (status._tag) {
    case "Done":
      return { actual: status.outcome === "warning" ? "warn" : "success", view }
    case "Misconfigured":
      return { actual: "config_error", message: errors[0], view }
    case "Blocked":
      return {
        actual: "blocked",
        message: `Waiting for ${status.by.map(waitingFor).join(", ")}`,
        view,
      }
    case "NeedsInput":
      return { actual: "fail", message: `Needs input: ${status.fields.join(", ")}`, view }
    case "Idle":
      return { actual: "idle", message: "The block did not run.", view }
    case "Running":
      return { actual: "running", message: "The block is still running.", view }
    case "Failed": {
      const { error } = status
      switch (error._tag) {
        case "TaskCancelled":
          return { actual: "cancelled", message: "The run was cancelled.", view }
        case "TaskTimedOut":
          return { actual: "timeout", message: "The run timed out.", view }
        case "TaskFailed":
          return {
            actual: "fail",
            message: error.message,
            ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
            view,
          }
        case "CredentialError":
          return { actual: "fail", message: credentialFailure(error), view }
        case "TaskBlocked":
          return { actual: "blocked", message: `Waiting for ${error.by.join(", ")}`, view }
        // Its message follows the prop's name, as the window says it.
        case "PropError":
          return { actual: "fail", message: `\`${error.prop}\` ${error.message}`, view }
        case "PathOutsideRoot":
          return { actual: "fail", message: error.message, view }
      }
    }
  }
}

/**
 * An external block's step, which reads the block and never runs it:
 * `ready` when the engine would start a run of it now, as its view offers
 * `run`. It does once the session is trusted, every block it waits for has
 * finished (`dependsOn`, `envFrom`, a sign-in it names, a repository, the
 * outputs it reads), each value it reads is filled, its own form is, and
 * it shows. Otherwise what its status says keeps it from starting.
 */
function readiness(view: BlockView, errors: ReadonlyArray<string>): Ended {
  return view.actions.includes("run") ? { actual: "ready", view } : endedAs(view, errors)
}

/**
 * Each input a test case set that its field holds invalid, by its form:
 * "The test's input cfg.tags is invalid: Expected a list."
 */
type InvalidInputs = ReadonlyMap<BlockId, ReadonlyArray<string>>

/**
 * `ended`, saying which inputs the test set that its form, or a form it
 * waits for, holds invalid. SetValues takes a value its field refuses, so
 * the form needs input and the blocks that read it wait, and neither says
 * why.
 */
function withInvalidInputs(ended: Ended, block: BlockId, invalid: InvalidInputs): Ended {
  const { view } = ended
  // A display block has no status, so no form keeps it waiting.
  const status = view === undefined || view.class === "display" ? undefined : view.status
  const forms =
    status?._tag === "NeedsInput"
      ? [block]
      : status?._tag === "Blocked"
        ? status.by.flatMap((by) => (by._tag === "WaitingFor" ? [by.block] : []))
        : []
  const said = forms.flatMap((form) => invalid.get(form) ?? []).join(" ")
  if (said === "") return ended
  return { ...ended, message: ended.message === undefined ? said : `${ended.message}. ${said}` }
}

interface Session {
  readonly client: CaseClient
  readonly session: SessionId
  readonly document: RunbookDocument
  /**
   * Each misconfigured block's errors, by its index, as the engine has
   * them: the parser's, then those it found opening the session (a form it
   * could not read, an output naming no field). The document's nodes hold
   * only the parser's.
   */
  readonly configErrors: ReadonlyMap<number, ReadonlyArray<string>>
  readonly generated: string
  readonly timeout: number
  readonly stop: Deferred.Deferred<void>
  readonly invalidInputs: InvalidInputs
  /** Each block the test case's `inputs` name, given a value or left empty. */
  readonly named: ReadonlySet<BlockId>
}

/**
 * The whole milliseconds since `started`, a `Clock.monotonicTimeNanos`
 * reading. Not the wall clock's: it can be set back mid-run, and a duration
 * it measured would be negative, which the report's schema refuses.
 */
export const millisSince = (started: bigint): Effect.Effect<number> =>
  Effect.map(Clock.monotonicTimeNanos, (now) => Number((now - started) / 1_000_000n))

/** The block once it stops running, or why the wait ended first: `millis` passed, or Ctrl-C or SIGTERM. */
const waitFor = (s: Session, block: BlockId, millis: number) =>
  Effect.gen(function* () {
    const started = yield* Clock.monotonicTimeNanos
    const waited = Effect.gen(function* () {
      for (;;) {
        const left = millis - (yield* millisSince(started))
        if (left <= 0) return undefined
        const { block: view, timedOut } = yield* s.client.WaitForBlock({
          session: s.session,
          block,
          timeoutMillis: Math.max(1, Math.min(left, LIMITS.maxWaitMillis)),
        })
        if (!timedOut) return view
      }
    })
    return yield* Effect.raceFirst(
      waited.pipe(Effect.map((view) => (view === undefined ? ("timedOut" as const) : view))),
      Deferred.await(s.stop).pipe(Effect.as("stopped" as const)),
    )
  })

/** Waits for the block to stop running, up to `millis`; then, or on Ctrl-C or SIGTERM, cancels it. */
const settle = (s: Session, block: BlockId, millis: number) =>
  Effect.gen(function* () {
    const outcome = yield* waitFor(s, block, millis)
    if (typeof outcome !== "string") return { view: outcome, why: undefined }
    yield* s.client.CancelBlock({ session: s.session, block })
    const { block: view } = yield* s.client.WaitForBlock({
      session: s.session,
      block,
      timeoutMillis: CANCEL_WAIT_MILLIS,
    })
    return { view, why: outcome }
  })

/** A credential block once its step's wait is over, and why the wait ended early, if it did. */
interface Settled {
  readonly view: BlockView
  readonly why: "timedOut" | "stopped" | "closed" | undefined
}

/** A credential block's state, as its view has it: a block of another class has none. */
const credentialOf = (view: BlockView) =>
  view.class === "credential" ? view.credential : undefined

/** A task's latest run's log, as its view has it: a block of another class runs nothing. */
const logOfView = (view: BlockView): LogPage | undefined =>
  view.class === "task" ? view.log : undefined

/** A credential block that started over: no state, and Idle until the engine starts it again. */
const startingOver = (view: BlockView): boolean =>
  view.class === "credential" && view.credential === undefined && view.status._tag === "Idle"

/** Whether `event` can end a credential block's starting over: it moves the block's state or status. */
const movesCredential = (event: EngineEvent, block: BlockId): boolean =>
  (event._tag === "CredentialChanged" || event._tag === "BlockStatusChanged") &&
  event.block === block

/**
 * Waits for the engine to log an event that moves the credential block
 * after `after`, a view's `sequence`, so none logged since that view is
 * missed: "moved", or why the wait ended first: the session closed,
 * `millis` passed, or Ctrl-C or SIGTERM. It reads the events a page at a
 * time (`ReadEvents`), not as the window's stream (`Events`), since an
 * agent's tools have no stream and `runCase` also drives a test over MCP.
 */
const nextMove = (s: Session, block: BlockId, after: number | undefined, millis: number) =>
  Effect.gen(function* () {
    const started = yield* Clock.monotonicTimeNanos
    const read = Effect.gen(function* () {
      let from = after
      for (;;) {
        const left = millis - (yield* millisSince(started))
        if (left <= 0) return "timedOut" as const
        const waits = Math.min(left, LIMITS.maxWaitMillis)
        const asked = yield* Clock.monotonicTimeNanos
        const page = yield* s.client.ReadEvents({
          session: s.session,
          ...(from === undefined ? {} : { after: from }),
          timeoutMillis: waits,
        })
        const events = page.events.map(({ event }) => event)
        if (events.some((event) => event._tag === "SessionClosed")) return "closed" as const
        if (events.some((event) => movesCredential(event, block))) return "moved" as const
        // No event comes after SessionClosed, so a read past it answers at once with none.
        if (events.length === 0 && (yield* millisSince(asked)) < waits) return "closed" as const
        from = page.next ?? from
      }
    })
    return yield* Effect.raceFirst(read, Deferred.await(s.stop).pipe(Effect.as("stopped" as const)))
  })

/**
 * Waits for a credential block to settle, up to `millis`: to stop running
 * (Detecting, Confirming, SigningIn) and to have a state. A block that
 * starts over, as what its props read changed, has no state, and is Idle,
 * not Running, until the engine starts it again, so WaitForBlock returns at
 * once: it is looked at again once the engine logs that it moved, its
 * `CredentialChanged` to Detecting as `CredentialStartedOver` promises. It
 * has no run to cancel: at the bound, or on Ctrl-C or SIGTERM, it is read
 * as it is then, and the test case's end closes the session, which stops
 * its provider's call.
 */
const settleCredential = (s: Session, block: BlockId, millis: number) =>
  Effect.gen(function* () {
    const started = yield* Clock.monotonicTimeNanos
    const left = Effect.map(millisSince(started), (since) => Math.max(1, millis - since))
    const now = s.client.GetBlock({ session: s.session, block })
    for (;;) {
      const outcome = yield* waitFor(s, block, yield* left)
      // A wait that ended early has passed `millis`, or `stop` is done.
      if (typeof outcome === "string") return { view: yield* now, why: outcome } satisfies Settled
      if (!startingOver(outcome)) return { view: outcome, why: undefined } satisfies Settled
      const move = yield* nextMove(s, block, outcome.sequence, yield* left)
      // A closed session's block stays as it was last shown.
      if (move === "closed") return { view: outcome, why: move } satisfies Settled
      if (move !== "moved") return { view: yield* now, why: move } satisfies Settled
      // `left` is never below 1 ms, so a move that keeps coming would look again past the bound.
      if ((yield* millisSince(started)) >= millis)
        return { view: yield* now, why: "timedOut" } satisfies Settled
    }
  })

/**
 * A credential block's step's end once its wait is over. At the wait's
 * bound, a block still looking for a login or checking one it found says
 * which, and the bound.
 */
function credentialEnded({ view, why }: Settled, errors: ReadonlyArray<string>): Ended {
  if (why === "closed")
    return {
      ...endedAs(view, errors),
      message: "The session closed before the block started again.",
    }
  const state = credentialOf(view)?._tag
  const doing =
    why !== "timedOut"
      ? undefined
      : state === "Detecting"
        ? "looking for a login"
        : state === "Confirming"
          ? "confirming the login it found"
          : undefined
  if (doing === undefined) return endedAs(view, errors)
  return {
    actual: "running",
    message: `The block was still ${doing} at the end of the step's ${CREDENTIAL_WAIT_MILLIS / 1000}-second wait.`,
    view,
  }
}

/**
 * For a form step's `set_outputs`: the field each output carries, as the
 * block declares it. A name it does not declare stays as written, so
 * SetValues refuses it.
 */
function fieldOfOutput(node: BlockNode | undefined): (output: string) => string {
  const declared =
    node?._tag === "Configured" && node.class === "form" ? node.block.outputs(node.props) : {}
  const fields = new Map(Object.entries(declared).map(([output, { field }]) => [output, field]))
  return (output) => fields.get(output) ?? output
}

type CredentialFailure = Extract<
  Extract<BlockStatus, { readonly _tag: "Failed" }>["error"],
  { readonly _tag: "CredentialError" }
>

/**
 * A credential block's error, as a step's message: the engine has
 * redacted every secret of the case's environment from it before it cut
 * it (`EngineOptions.secrets`, `engineFor`). A report is read in a terminal,
 * so each invisible character is marked (`markedInvisible`): a
 * signed-out block's last error comes from its state, which the engine
 * does not mark.
 */
function credentialFailure(error: CredentialFailure): string {
  return markedInvisible(`${error.kind}: ${error.message}`)
}

/** A provider's words in a report: cut (`providerWords`), then each invisible character marked. */
const shown = (words: string): string => markedInvisible(providerWords(words))

/**
 * What a signed-in credential block found, as a step's message: never a
 * secret. A step that expects skip also says what to change. The login's
 * principal and source are the provider's words, which the engine keeps
 * whole: each is cut as every client cuts them (`providerWords`) and its
 * invisible characters marked, since a report is read in a terminal.
 */
function signedIn(ended: Ended, expect: ExpectedStatus): Ended {
  const credential = ended.view === undefined ? undefined : credentialOf(ended.view)
  if (ended.actual !== "success" || credential?._tag !== "Ready") return ended
  const found = `It found a login: ${shown(credential.identity.principal)}, from ${shown(credential.source)}.`
  return {
    ...ended,
    message:
      expect === "skip"
        ? `${found} Empty the variables it reads in the test's env, or expect success.`
        : found,
  }
}

/**
 * A credential block that found no login it could use, as a step's end:
 * `skip`. A login it found and passed over, as one its provider refused,
 * counts as none; the step's message says why it was passed over.
 */
function noLogin(view: BlockView): Ended {
  const state = credentialOf(view)
  const why =
    state?._tag === "SignedOut" && state.lastError !== undefined
      ? ` ${credentialFailure(state.lastError)}`
      : ""
  return { actual: "skip", message: `No login was found to sign in with.${why}`, view }
}

/**
 * Runs the step's block, or skips it, and says how it ended. A credential
 * block's step, whatever it expects, looks for a login: so `skip` is what
 * it does when it finds none. Any other block's `skip` doesn't run it.
 */
const runBlock = (
  s: Session,
  step: Step,
  target: Target | undefined,
  node: BlockNode | undefined,
) =>
  Effect.gen(function* () {
    const expect = step.expect ?? DEFAULT_EXPECT
    const block = toBlockId(step.block)
    const errors = (node === undefined ? undefined : s.configErrors.get(node.index)) ?? []
    if (node?.class === "credential") {
      const looked = yield* settleCredential(s, block, CREDENTIAL_WAIT_MILLIS)
      const state = credentialOf(looked.view)?._tag
      // As today's runner: a login it finds is used, so the test confirms it, as the person would.
      if (state === "Found") {
        yield* s.client.ActOnCredential({ session: s.session, block, action: { _tag: "Confirm" } })
        // Confirming, which is running, until the provider has checked the login.
        const checked = yield* settleCredential(s, block, CREDENTIAL_WAIT_MILLIS)
        const after = credentialOf(checked.view)
        // The provider refused the login it found: the block is signed out, saying why.
        if (after?._tag === "SignedOut" && after.lastError !== undefined)
          return {
            actual: "fail",
            message: credentialFailure(after.lastError),
            view: checked.view,
          } satisfies Ended
        return signedIn(credentialEnded(checked, errors), expect)
      }
      // As today's runner: with no login to find, the step is skipped.
      if (state === "SignedOut") return noLogin(looked.view)
      return signedIn(credentialEnded(looked, errors), expect)
    }
    if (expect === "skip") return { actual: "skip" } satisfies Ended
    if (target?.kind === "display" || node?.class === "display")
      return endedAs(yield* s.client.GetBlock({ session: s.session, block }), errors)
    // An external block never runs: its step, which expects blocked or ready, reads it.
    if (target?.kind === "external") {
      const shows = node?.class === "task" ? yield* showing(s, node, block, expect) : undefined
      return shows ?? readiness(yield* s.client.GetBlock({ session: s.session, block }), errors)
    }
    if (step.set_outputs !== undefined) {
      const fieldOf = fieldOfOutput(node)
      const given = Object.entries(step.set_outputs)
      const { rejected } = yield* s.client.SetValues({
        session: s.session,
        block,
        values: Object.fromEntries(given.map(([output, value]) => [fieldOf(output), value])),
      })
      // Each refusal under the output the test file names, not the field it carries.
      const refused = given.flatMap(([output]) => {
        const field = fieldOf(output)
        return Object.hasOwn(rejected, field) ? [[output, rejected[field]] as const] : []
      })
      if (refused.length > 0)
        return {
          actual: "fail",
          message: refused.map(([name, why]) => `set_outputs.${name}: ${why}`).join("; "),
        } satisfies Ended
    }
    if (node?.class === "task") {
      const shows = yield* showing(s, node, block, expect)
      if (shows !== undefined) return shows
    }
    const result = yield* (
      s.client
        .RunBlock({
          session: s.session,
          block,
          // Sent ahead, naming no subject: the test file's own answer for whatever the run meets.
          ...(step.answer === undefined ? {} : { answer: { choice: step.answer, ahead: true } }),
        })
        // An agent driving the test case over MCP may be refused a run a person may make.
        .pipe(Effect.catchIf(isForbidden, (forbidden) => Effect.succeed(forbidden)))
    )
    switch (result._tag) {
      case "Forbidden":
        return {
          actual: "fail",
          message:
            result.reason === "personOnlyChoice"
              ? `Only a person gives ${step.answer === undefined ? "that answer" : `answer: ${step.answer}`}: an agent's is refused.`
              : `The ${result.origin} may not run it: ${result.reason}.`,
        }
      case "Submitted":
        return endedAs(yield* s.client.GetBlock({ session: s.session, block }), errors)
      case "AwaitingApproval":
        return { actual: "fail", message: "The run waits for an approval no one can give." }
      // The block asks its question, and the step doesn't answer it: nothing is done unasked.
      case "Asked": {
        const view = yield* s.client.GetBlock({ session: s.session, block })
        // Only a task's run asks a question.
        const question = view.class === "task" ? view.question : undefined
        // A choice that does more than its block (`effects`) is never a test's to give.
        const given = (question?.choices ?? []).flatMap((choice) =>
          "effects" in choice && choice.effects !== undefined ? [] : [choice.key],
        )
        return {
          actual: "fail",
          message:
            question === undefined
              ? `The block asked about ${result.subject}, and the step doesn't answer it: give it answer.`
              : `${question.heading}: ${result.subject}. The step doesn't answer it${given.length === 0 ? ", and no answer it offers is a test's to give." : `: give it answer: ${given.join(" or ")}.`}`,
          view,
        }
      }
      case "Refused": {
        const view = yield* s.client.GetBlock({ session: s.session, block })
        const { reason } = result
        switch (reason._tag) {
          case "Misconfigured":
            return { actual: "config_error", message: errors[0], view }
          case "Blocked": {
            const ended = endedWith({ _tag: "Blocked", by: reason.by }, view, errors)
            const waiting = yield* Effect.forEach(reason.by, (blocker) => waitingWords(s, blocker))
            return { ...ended, message: `Waiting for ${waiting.join(", ")}` }
          }
          case "NeedsInput":
            return { actual: "fail", message: `Needs input: ${reason.fields.join(", ")}`, view }
          case "NeedsReview":
            return {
              actual: "fail",
              message: `Needs review: ${reason.unreviewed.join(", ")}`,
              view,
            }
          case "AlreadyRunning":
            return { actual: "fail", message: "The block is already running.", view }
          // It passed, as a Finish with no final check does, and has nothing more to run.
          case "AlreadyDone":
            return endedAs(view, errors)
          // It hid after `showing` looked: as the app's, its button went before a click reached it.
          case "Hidden":
            return { actual: "hidden", message: "The block is hidden.", view }
          // A test sends no next run's version, so the engine never refuses its run as changed.
          case "NextRunChanged":
            return { actual: "fail", message: "The block's next run changed.", view }
          // Nor a next files' version, so the engine never refuses its run as one whose files changed.
          case "NextFilesChanged":
            return { actual: "fail", message: "The block's next files changed.", view }
          // Only an agent's Update is refused so, and the test CLI runs as a person.
          case "OutputChanged":
            return { actual: "fail", message: "A file the block writes changed.", view }
          // A test's answer names no subject, so the engine never refuses it as gone.
          case "QuestionGone":
            return { actual: "fail", message: "The question the run asked is gone.", view }
          // Nor checks it, as only a reply is checked.
          case "QuestionUnchecked":
            return {
              actual: "fail",
              message: "Runbooks couldn't tell in time whether the block's question still holds.",
              view,
            }
          // Its test file refuses such a choice as it loads, so only a block that changed since
          // gets here.
          case "ReplyOnly":
            return {
              actual: "fail",
              message: `The block takes answer: ${step.answer} only as a person's reply: it does more than the block declares.`,
              view,
            }
          // Its test file is checked against the block's choices as it loads, so only a block
          // that changed since gets here.
          case "NotOffered":
            return {
              actual: "fail",
              message:
                reason.offered.length === 0
                  ? `The block asks no question, so it takes no answer: ${step.answer}.`
                  : `The block doesn't offer answer: ${step.answer}. It offers ${reason.offered.join(" or ")}.`,
              view,
            }
        }
      }
      case "Started": {
        const { view, why } = yield* settle(s, block, s.timeout)
        const ended = endedAs(view, errors)
        if (why === "timedOut")
          return {
            ...ended,
            actual: "timeout",
            message: `The run took longer than ${s.timeout} ms.`,
          }
        return ended
      }
    }
  })

/**
 * For a task, the step's end when whether it shows decides it, as the app's
 * window has it (`BlockSummary.hidden`): `hidden`, and why, when it is, so
 * it does not run; `shown`, and why, when the step expects it hidden. A
 * task that shows and is expected to run gets undefined, and runs.
 */
const showing = (s: Session, node: BlockNode, block: BlockId, expect: ExpectedStatus) =>
  Effect.gen(function* () {
    const view = yield* s.client.GetBlock({ session: s.session, block, logLimit: 0 })
    if (view.hidden !== true && expect !== "hidden") return undefined
    // The conditions that apply, outermost first: a misconfigured block's applies to nothing.
    const around = (enclosingConditions(s.document).get(node.index) ?? []).flatMap((index) => {
      const outer = s.document.blocks[index]
      return outer?.showWhen === undefined || outer._tag === "Misconfigured"
        ? []
        : [{ outer, condition: outer.showWhen }]
    })
    const own = node._tag === "Misconfigured" ? undefined : node.showWhen
    const outputs = yield* s.client.GetOutputs({ session: s.session })
    // A display block has no status: a condition on its result reads it as not run.
    const statuses = new Map<BlockId, BlockStatus | undefined>()
    for (const { _tag, block: named } of [
      ...around.map(({ condition }) => condition),
      ...(own === undefined ? [] : [own]),
    ])
      if (_tag === "Result" && !statuses.has(named)) {
        const read = yield* s.client.GetBlock({ session: s.session, block: named, logLimit: 0 })
        statuses.set(named, read.class === "display" ? undefined : read.status)
      }
    const now = (condition: ShowCondition) => conditionNow(condition, statuses, outputs)
    const reads: ConditionReads = {
      status: (condition) => statuses.get(condition.block),
      output: (condition) => {
        const value = outputs[condition.block]?.[condition.key]
        return value === undefined ? undefined : value._tag === "Shown" ? value.value : "<redacted>"
      },
    }
    const holding = (condition: ShowCondition) =>
      `shows only when ${describeShowCondition(condition)}, and ${now(condition)}`
    if (view.hidden === true) {
      // The first that doesn't hold, outermost first, hides it: the engine said it is hidden.
      const hider = around.find(({ condition }) => !conditionHolds(condition, reads))
      return {
        actual: "hidden",
        message:
          hider !== undefined
            ? `It is inside ${blockName(hider.outer)}, which ${holding(hider.condition)}.`
            : own !== undefined
              ? `It ${holding(own)}.`
              : "It is hidden.",
        view,
      } satisfies Ended
    }
    return {
      actual: "shown",
      message:
        own === undefined && around.length === 0
          ? "It has no showWhenBlock and is inside no block that hides it."
          : own !== undefined
            ? `It ${holding(own)}.`
            : "Every block around it shows it.",
      view,
    } satisfies Ended
  })

/** What a condition reads now, as words: "check ended in fail", "it is \"github\"". */
function conditionNow(
  condition: ShowCondition,
  statuses: ReadonlyMap<BlockId, BlockStatus | undefined>,
  outputs: Readonly<Record<string, Readonly<Record<string, OutputView>>>>,
): string {
  switch (condition._tag) {
    case "Result": {
      const status = statuses.get(condition.block)
      const ending = endingOf(status)
      if (ending !== undefined) return `${condition.block} ended in ${ending}`
      if (status?._tag === "Running") return `${condition.block} is running`
      return status?._tag === "Failed"
        ? `${condition.block}'s run was stopped`
        : `${condition.block} has not run`
    }
    case "Output": {
      const value = outputs[condition.block]?.[condition.key]
      if (value === undefined) return `${condition.block} has not output ${condition.key}`
      return value._tag === "Hidden" ? "it is <redacted>" : `it is ${JSON.stringify(value.value)}`
    }
  }
}

/** The longest value `--verbose` prints of an input, as today's runner cut it. */
const MAX_INPUT_CHARS = 80

/** A value as one line of at most `MAX_INPUT_CHARS`, each character a reader can't see written as its code point. */
const inputShown = (value: FieldValue): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return markedOneLine(
    text.length > MAX_INPUT_CHARS ? `${cutText(text, MAX_INPUT_CHARS - 3)}...` : text,
  )
}

/**
 * What `--verbose` prints of a test case's inputs, once they are entered:
 * a header, then each input as `block.field = value`, in order. A field
 * that is not shown to be sensitive prints as `<redacted>`.
 */
const inputLines = (
  client: CaseClient,
  session: SessionId,
  label: string,
  testName: string,
  answers: ReadonlyMap<string, Readonly<Record<string, FieldValue>>>,
) =>
  Effect.gen(function* () {
    const entries: Array<readonly [string, string]> = []
    for (const [id, values] of answers) {
      const view = yield* client.GetBlock({ session, block: toBlockId(id), logLimit: 0 })
      const fields = view.class === "form" || view.class === "task" ? (view.fields ?? []) : []
      for (const [name, value] of Object.entries(values))
        entries.push([
          `${id}.${name}`,
          fields.find((field) => field.name === name)?.sensitive === false
            ? inputShown(value)
            : "<redacted>",
        ])
    }
    const prefix = markedOneLine(label)
    return [
      `${prefix} --- Test Inputs: ${markedOneLine(testName)} ---`,
      ...entries
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => `${prefix}   ${markedOneLine(key)} = ${value}`),
    ]
  })

/** The last lines of the block's latest run's log, as text. */
const logOf = (s: Session, block: BlockId) =>
  Effect.gen(function* () {
    const log = logOfView(yield* s.client.GetBlock({ session: s.session, block, logLimit: 0 }))
    const total = log?.total ?? 0
    if (total === 0) return undefined
    const page = yield* s.client.GetBlock({
      session: s.session,
      block,
      logOffset: Math.max(0, total - REPORTED_LOG_LINES),
      logLimit: REPORTED_LOG_LINES,
    })
    return (logOfView(page)?.lines ?? []).map((line) => line.text).join("\n")
  })

/**
 * Whether `ended` is what the step expects, and why not. `errors` are the
 * block's configuration's. A step the test does not list (`implicit`)
 * passes a hidden block, as the app does not show it either.
 */
function verdict(
  step: Step,
  expect: ExpectedStatus,
  ended: Ended,
  errors: ReadonlyArray<string>,
  implicit: boolean,
) {
  if (implicit && ended.actual === "hidden") return { passed: true, message: ended.message }
  if (ended.actual !== expect)
    return {
      passed: false,
      message: `Expected ${expect}, got ${ended.actual}${ended.message === undefined ? "" : `: ${ended.message}`}`,
    }
  if (expect === "config_error" && step.error_contains !== undefined) {
    const wanted = step.error_contains.toLowerCase()
    if (!errors.some((message) => message.toLowerCase().includes(wanted)))
      return {
        passed: false,
        message: `No configuration error contains "${step.error_contains}": ${errors.join("; ") || "none"}`,
      }
  }
  return { passed: true, message: ended.message }
}

/** `outputs.<block>.<key>`, as `missing_outputs` writes one. */
const OUTPUT_REFERENCE = /^outputs\.([^.]+)\.(.+)$/u

/** The block a step names: the first with its id, as written or normalized, as a later block with it is a `duplicateId` error. */
const nodeNamed = (document: RunbookDocument, id: string): BlockNode | undefined =>
  document.blocks.find((b) => b.id !== undefined && (b.id === id || b.idAsWritten === id))

/**
 * The blocks a `config_error` step names: each with the id of the first that
 * has the one it gives, as written or normalized. A later block of an id is a
 * `duplicateId` error, and the step that names the id expects it.
 */
const nodesNamed = (document: RunbookDocument, id: string): ReadonlyArray<BlockNode> => {
  const first = nodeNamed(document, id)
  return first === undefined ? [] : document.blocks.filter((b) => b.id === first.id)
}

const runStep = (
  s: Session,
  step: Step,
  target: Target | undefined,
  verbose: boolean,
  implicit: boolean,
) =>
  Effect.gen(function* () {
    const started = yield* Clock.monotonicTimeNanos
    const expect = step.expect ?? DEFAULT_EXPECT
    const node = nodeNamed(s.document, step.block)
    const report = (ended: Ended, passed: boolean, message: string | undefined, log?: string) =>
      Effect.map(millisSince(started), (durationMillis): StepReport => ({
        block: step.block,
        expected: expect,
        actual: ended.actual,
        passed,
        ...(ended.exitCode === undefined ? {} : { exitCode: ended.exitCode }),
        durationMillis,
        ...(message === undefined ? {} : { message }),
        // A display block publishes no outputs.
        outputs:
          ended.view === undefined || ended.view.class === "display" ? {} : ended.view.outputs,
        ...(log === undefined ? {} : { log }),
        assertions: [],
      }))
    if (node === undefined || !isBlockId(step.block))
      return yield* report(
        { actual: "missing" },
        false,
        `The runbook has no block with the id "${step.block}".`,
      )
    // Today's runner ran no DirPicker in a test with no steps. So a form the
    // test's inputs don't name is left as it is when it needs input, and a
    // block that reads it waits for it.
    if (implicit && node.class === "form" && !s.named.has(toBlockId(step.block))) {
      const view = yield* s.client.GetBlock({
        session: s.session,
        block: toBlockId(step.block),
        logLimit: 0,
      })
      if (view.class === "form" && view.status._tag === "NeedsInput")
        return yield* report(
          { actual: "skip", view },
          true,
          `Left as it is: the test's inputs don't name it, and it needs ${view.status.fields.join(", ")}. A block that reads it waits for it.`,
        )
    }
    // A `config_error` step is about every block with its id. The engine finds the first
    // by the id, so when only a later block has an error, it is read from the document's.
    const named = expect === "config_error" ? nodesNamed(s.document, step.block) : [node]
    const errors = named.flatMap((each) => s.configErrors.get(each.index) ?? [])
    const firstErrors = s.configErrors.get((named[0] ?? node).index) ?? []
    const ended: Ended =
      expect === "config_error" && firstErrors.length === 0 && errors.length > 0
        ? { actual: "config_error", message: errors[0] }
        : withInvalidInputs(
            yield* runBlock(s, step, target, node),
            toBlockId(step.block),
            s.invalidInputs,
          )
    let { passed, message } = verdict(step, expect, ended, errors, implicit)
    if (passed && expect === "blocked" && step.missing_outputs !== undefined) {
      const outputs = yield* s.client.GetOutputs({ session: s.session })
      const present = step.missing_outputs.filter((reference) => {
        const [, block, key] = OUTPUT_REFERENCE.exec(reference) ?? []
        return block !== undefined && key !== undefined && outputs[block]?.[key] !== undefined
      })
      if (present.length > 0) {
        passed = false
        message = `Expected these outputs to be missing, but they are set: ${present.join(", ")}`
      }
    }
    const ran = ended.actual !== "skip" && ended.actual !== "missing"
    // Only a task has a log, so a step that ended on another class's view, such as a
    // sign-in the closing session ended, has none to ask a session that may be gone for.
    const hasLog = ended.view === undefined || ended.view.class === "task"
    const log =
      ran && hasLog && (verbose || !passed) ? yield* logOf(s, toBlockId(step.block)) : undefined
    return yield* report(ended, passed, message, log)
  })

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

const assertion = (type: string, failure: string | undefined): AssertionResult =>
  failure === undefined ? { type, passed: true } : { type, passed: false, message: failure }

const check = (s: Session, a: Assertion) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const at = (p: string) => (path.isAbsolute(p) ? p : path.resolve(s.generated, p))
    /** Why `p` is there but can't be read: a path assertion fails on it, whichever it is. */
    const unreadable = (p: string, cause: unknown) => `${p} can't be read: ${errorMessage(cause)}`
    /** What is at `p`: its stat, nothing (`undefined`), or why it can't be read. */
    const statOf = (p: string) =>
      fs.stat(at(p)).pipe(
        Effect.map((stat) => ({ stat })),
        Effect.catchTags({
          FileNotFoundError: () => Effect.succeed({ stat: undefined }),
          FileReadError: ({ cause }) => Effect.succeed({ error: unreadable(p, cause) }),
        }),
      )
    const readText = (p: string) =>
      fs.readFileUpTo(at(p), MAX_ASSERTED_FILE_BYTES).pipe(
        Effect.map(({ text, truncated }) =>
          truncated ? { error: `${p} is larger than ${MAX_ASSERTED_FILE_BYTES} bytes.` } : { text },
        ),
        Effect.catchTags({
          FileNotFoundError: () => Effect.succeed({ error: `${p} does not exist.` }),
          FileReadError: ({ cause }) => Effect.succeed({ error: unreadable(p, cause) }),
        }),
      )
    const output = (block: string, key: string) =>
      Effect.map(s.client.GetOutputs({ session: s.session }), (all) => all[toBlockId(block)]?.[key])
    switch (a.type) {
      case "file_exists": {
        const found = yield* statOf(a.path)
        if ("error" in found) return assertion(a.type, found.error)
        return assertion(a.type, found.stat?.isFile ? undefined : `${a.path} is not a file.`)
      }
      case "dir_exists": {
        const found = yield* statOf(a.path)
        if ("error" in found) return assertion(a.type, found.error)
        return assertion(a.type, found.stat?.isDirectory ? undefined : `${a.path} is not a folder.`)
      }
      // Only where nothing is: a path that can't be read may hold anything.
      case "file_not_exists":
      case "dir_not_exists": {
        const found = yield* statOf(a.path)
        if ("error" in found) return assertion(a.type, found.error)
        return assertion(a.type, found.stat === undefined ? undefined : `${a.path} exists.`)
      }
      case "file_contains":
      case "file_not_contains": {
        const read = yield* readText(a.path)
        if ("error" in read) return assertion(a.type, read.error)
        const has = read.text.includes(a.contains)
        return assertion(
          a.type,
          has === (a.type === "file_contains")
            ? undefined
            : `${a.path} ${has ? "contains" : "does not contain"} "${a.contains}".`,
        )
      }
      case "file_matches": {
        const read = yield* readText(a.path)
        if ("error" in read) return assertion(a.type, read.error)
        return assertion(
          a.type,
          a.pattern.test(read.text) ? undefined : `${a.path} does not match ${a.pattern.source}.`,
        )
      }
      case "file_equals": {
        const read = yield* readText(a.path)
        if ("error" in read) return assertion(a.type, read.error)
        return assertion(
          a.type,
          read.text === a.value ? undefined : `${a.path} is not "${a.value}".`,
        )
      }
      case "output_exists": {
        const value = yield* output(a.block, a.output)
        return assertion(
          a.type,
          value === undefined ? `${a.block} has no output ${a.output}.` : undefined,
        )
      }
      case "output_equals":
      case "output_matches": {
        const value = yield* output(a.block, a.output)
        if (value === undefined) return assertion(a.type, `${a.block} has no output ${a.output}.`)
        if (value._tag === "Hidden")
          return assertion(
            a.type,
            `${a.block}'s output ${a.output} is sensitive, so a test cannot read it.`,
          )
        if (a.type === "output_equals")
          return assertion(
            a.type,
            value.value === a.value
              ? undefined
              : `${a.block}.${a.output} is "${value.value}", not "${a.value}".`,
          )
        return assertion(
          a.type,
          a.pattern.test(value.value)
            ? undefined
            : `${a.block}.${a.output} is "${value.value}", which does not match ${a.pattern.source}.`,
        )
      }
      case "files_generated": {
        const files = yield* s.client
          .GetBlock({ session: s.session, block: toBlockId(a.block), logLimit: 0 })
          .pipe(
            // Only a task's run writes files.
            Effect.map((view) => Option.some(view.class === "task" ? (view.files ?? []) : [])),
            Effect.catchTag("UnknownBlock", () => Effect.succeedNone),
          )
        if (Option.isNone(files))
          return assertion(a.type, `The runbook has no block with the id "${a.block}".`)
        const count = files.value.filter(({ change }) => change !== "deleted").length
        const wanted = a.min_count ?? 1
        return assertion(
          a.type,
          count >= wanted
            ? undefined
            : `${a.block} generated ${count} ${count === 1 ? "file" : "files"}, fewer than ${wanted}.`,
        )
      }
      case "script":
        return assertion(a.type, "script assertions are not built yet.")
    }
  })

/** Checks each assertion in order, up to the first that fails. */
const checkAll = (s: Session, assertions: ReadonlyArray<Assertion>) =>
  Effect.gen(function* () {
    const reports: AssertionResult[] = []
    for (const a of assertions) {
      const report = yield* check(s, a)
      reports.push(report)
      if (!report.passed) break
    }
    return reports
  })

// ---------------------------------------------------------------------------
// One test case
// ---------------------------------------------------------------------------

/**
 * The prefix each step's `env_prefix` gives its block, which the test file
 * holds to one a block (`bindingIssues`). The block looks for a login once,
 * as the session is trusted, so a prefix is the test case's, not its step's.
 */
function envPrefixesOf(test: TestCase): ReadonlyMap<BlockId, string> {
  return new Map(
    (test.steps ?? []).flatMap((step) => {
      // A step that names no block is left to the run, which fails it.
      const block = Option.getOrUndefined(decodeBlockId(step.block))
      return step.env_prefix === undefined || block === undefined
        ? []
        : [[block, step.env_prefix] as const]
    }),
  )
}

/** Each block once, in document order: an external one skipped, the rest expected to succeed. */
function everyBlock(loaded: Loaded): ReadonlyArray<Step> {
  return loaded.document.blocks.flatMap((node) => {
    if (node.idAsWritten === undefined) return []
    const target = loaded.targets.get(node.idAsWritten)
    return [
      { block: node.idAsWritten, expect: target?.kind === "external" ? "skip" : DEFAULT_EXPECT },
    ]
  })
}

/**
 * A test case's `env` as its runs get it: each value with
 * `${RUNBOOKS_TEST_DIR}` as the real path of `folder`, the one
 * runbook_test.yml is in (the gate's copy, when the gate runs it). Fails
 * with why, when that folder can't be read.
 */
const expandedEnv = (env: Readonly<Record<string, string>>, folder: string) =>
  Effect.gen(function* () {
    // A value with no `${` is as written: no token, no `$${`.
    if (!Object.values(env).some((value) => value.includes("${"))) return env
    const fs = yield* FileSystem
    const real = yield* fs
      .realpath(folder)
      .pipe(
        Effect.mapError(
          (error) =>
            `The folder ${folder}, which \${RUNBOOKS_TEST_DIR} names, could not be read: ${error._tag === "FileReadError" ? errorMessage(error.cause) : "it does not exist"}.`,
        ),
      )
    return Object.fromEntries(
      Object.entries(env).map(([name, value]) => [name, expandEnvValue(value, real)]),
    )
  })

/**
 * The engine one test case runs on: its own, over `folder`, with nothing of
 * the person's. `openingProblems.ts` opens each runbook on one the same way.
 */
export const engineFor = <R extends Registry>(
  options: Pick<RunOptions<R>, "registry" | "appVersion" | "credentialProviders">,
  folder: string,
  environment: Readonly<Record<string, string>>,
  envPrefixes: ReadonlyMap<BlockId, string>,
) =>
  serveEngine({
    registry: options.registry,
    appVersion: options.appVersion,
    workingFolders: path.join(folder, "working"),
    stateFolders: path.join(folder, "state"),
    processEnvironment: environment,
    // A run's CI log is often public: the engine takes every secret of the case's environment out
    // of a provider's words, before it cuts them, other sign-in blocks' variables among them.
    secrets: secretValues(environment).map((value) => Redacted.make(value)),
    // As today's runner: the test file's `timeout` setting, which `settle` keeps, limits every step.
    blockTimeLimits: "ignore",
    // As today's runner: a test's inputs reach each block that reads them, with no Submit.
    formValues: "live",
    // As today's runner: a step's env_prefix names where its block looks first.
    envPrefixes,
    // As today's runner: a service principal's tenants are not checked.
    servicePrincipalTenants: "ignore",
  }).pipe(
    Layer.provideMerge(DefaultSettings),
    Layer.provide(options.credentialProviders),
    Layer.provide(NoSavedSessions),
  )

/**
 * How long, in all, the log waits as the session closes: for the events
 * logged so far, the reads of what dropped events held, and the events the
 * close logs.
 */
const LOG_DRAIN_MILLIS = 5_000

/** A test case's log, as `--verbose` prints it while the case runs. */
export interface CaseLog {
  /**
   * Prints what the session logged so far and what its blocks hold that a
   * dropped event held, closes the session, and prints what the close
   * logs, waiting at most `LOG_DRAIN_MILLIS` in all. If it stops waiting,
   * it closes the session, and prints a note for each block whose lines it
   * may not have printed.
   */
  readonly close: Effect.Effect<void>
}

/** What the log has printed of a block's run. */
interface Printed {
  readonly run: RunId
  /** The place in the run's log before which the log has printed each line, or counted it in a note. */
  next: number
  /**
   * The sequence of the event the log last printed the run's lines for, or
   * read them at: -1 before either.
   */
  at: number
}

/** A block's latest run's log, as the session held it when the log started to close. */
interface Held {
  readonly run: RunId
  /** How many lines the run had logged. */
  readonly total: number
  /** Whether the run was still going, so may have logged more since. */
  readonly running: boolean
}

const linesOf = (count: number) => (count === 1 ? "1 line" : `${count} lines`)

/** What the log prints in place of `count` lines the block's log no longer holds. */
const droppedNote = (count: number) =>
  `[Runbooks dropped ${linesOf(count)} here: the block's log kept only its newest]`

/**
 * What the log prints in place of the rest of a block's earlier run, when
 * events were dropped after its last line printed: the block's log has only
 * its latest run, so nothing says whether the earlier one had more.
 */
const EARLIER_RUN_NOTE =
  "[Runbooks may have dropped lines here: the block's log kept only its newest run]"

/** What the log prints in place of `count` lines it could not read from the block's log. */
const unreadNote = (count: number) =>
  `[runbooks test could not read ${linesOf(count)} here from the block's log]`

/**
 * What the log prints in place of the lines of a block it had not printed
 * when it stopped waiting: `count` of them, or, when it can't count them,
 * some.
 */
const stoppedNote = (count: number | undefined) =>
  `[Runbooks stopped waiting: ${count === undefined ? "lines" : linesOf(count)} of the log may be missing]`

/**
 * Prints each log line of the session with `print`, by its block, while the
 * test case runs, until `close`.
 *
 * A run's lines can miss the log's events two ways. The session keeps its
 * last `LIMITS.keptEvents` events, so the log, behind a script that writes
 * faster than it prints, can find events dropped before it took them: the
 * jump in `sequence` shows it. And a block's log keeps its latest run's
 * newest lines (`MAX_RUN_LOG_LINES` in the engine), so a script that writes
 * more than that between two of the engine's sends of its lines loses the
 * oldest before an event holds them. The log reads from the block what it
 * missed:
 *
 * - When a run's next `LogLines` starts past the last line printed, and
 *   events were dropped since the log last took the run's lines, it reads
 *   the lines between from the block, then prints the event's. With none
 *   dropped, the engine dropped those lines before it sent them, as it
 *   sends a run's lines from the oldest the block holds: the block holds
 *   none of them, and the log says how many without reading.
 * - Before the session closes, once the log has taken every event logged so
 *   far, if any was dropped, it reads from each block what it has not
 *   printed, as no event will bring it.
 *
 * Where the block no longer holds a line, the log prints one line in place
 * of those it lacks, saying how many. Where a block's run gave way to the
 * next after events were dropped, the log can't count what the earlier run
 * lost, and says it may have. While no event is dropped it reads nothing.
 * A read starts at the oldest line asked for that the block still holds,
 * takes at most `LIMITS.maxLogLimit` lines, and prints at least one or ends
 * the reading. A block holds at most `MAX_RUN_LOG_LINES`, so the lines one
 * gap lacks take at most that over `LIMITS.maxLogLimit` reads: two today.
 *
 * The close waits at most `LOG_DRAIN_MILLIS` in all: a consumer of `print`
 * slower than the script could keep it waiting. When it stops waiting,
 * each block's note counts what the log has not printed of what the block
 * held as the close started; a block that was still running, or has run
 * again since its lines last printed, may have more, and its note gives no
 * count.
 */
export const streamLogs = (
  client: LogClient,
  session: SessionId,
  print: (block: BlockId, text: string) => Effect.Effect<void>,
): Effect.Effect<CaseLog, never, Scope.Scope> =>
  Effect.gen(function* () {
    const printing = new Map<BlockId, Printed>()
    /** The sequence the next event has, unless events before it were dropped. */
    let next = 0
    /** The sequence of the latest event that came after dropped ones. */
    let jumped: number | undefined
    /** The sequence of the latest event the log has taken, past every sequence once it ends. */
    const taken = yield* SubscriptionRef.make(-1)
    // An event's lines and the reads before the close print one at a time, in order.
    const one = yield* Semaphore.make(1)

    /**
     * Prints those of `lines`, from place `offset` of `printed`'s run, the
     * log has not printed. `offset` is at most `printed.next`.
     */
    const printFrom = (
      block: BlockId,
      printed: Printed,
      offset: number,
      lines: ReadonlyArray<LogLine>,
    ) =>
      Effect.forEach(
        lines.slice(printed.next - offset),
        (line) =>
          Effect.andThen(
            print(block, line.text),
            Effect.sync(() => {
              printed.next += 1
            }),
          ),
        { discard: true },
      )

    /** Prints `note` with how many lines of `printed`'s run before place `to` the log has not printed, in their place. */
    const countTo = (
      block: BlockId,
      printed: Printed,
      to: number,
      note: (count: number) => string,
    ) =>
      printed.next >= to
        ? Effect.void
        : Effect.andThen(
            print(block, note(to - printed.next)),
            Effect.sync(() => {
              printed.next = to
            }),
          )

    /**
     * What the log has printed of `block`'s run `run`: nothing yet, if it
     * printed another run, and in place of the rest of that one, if events
     * were dropped since, that it may have lost lines.
     */
    const printedOf = (block: BlockId, run: RunId) =>
      Effect.gen(function* () {
        const printed = printing.get(block)
        if (printed?.run === run) return printed
        if (printed !== undefined && jumped !== undefined && jumped > printed.at)
          yield* print(block, EARLIER_RUN_NOTE)
        const started: Printed = { run, next: 0, at: -1 }
        printing.set(block, started)
        return started
      })

    /**
     * Prints the lines of `printed`'s run up to place `to`, read from the
     * block's log, and a note in place of those it lacks.
     */
    const readUpTo = (block: BlockId, printed: Printed, to: number) =>
      Effect.gen(function* () {
        while (printed.next < to) {
          const read = yield* Effect.result(
            client.GetBlock({
              session,
              block,
              logOffset: printed.next,
              logLimit: Math.min(to - printed.next, LIMITS.maxLogLimit),
            }),
          )
          if (Result.isFailure(read)) return yield* countTo(block, printed, to, unreadNote)
          const page = logOfView(read.success)
          // The block ran again since: it holds only its latest run's lines.
          if (page?.run !== printed.run) return yield* countTo(block, printed, to, droppedNote)
          const kept = Math.min(page.offset, to)
          yield* countTo(block, printed, kept, droppedNote)
          const lines = page.lines.slice(0, to - kept)
          if (lines.length === 0) return yield* countTo(block, printed, to, droppedNote)
          yield* printFrom(block, printed, kept, lines)
        }
      })

    const take = (envelope: EventEnvelope) =>
      Effect.gen(function* () {
        if (envelope.sequence !== next) jumped = envelope.sequence
        next = envelope.sequence + 1
        const { event } = envelope
        if (event._tag === "LogLines") {
          const printed = yield* printedOf(event.block, event.run)
          yield* jumped !== undefined && jumped > printed.at
            ? readUpTo(event.block, printed, event.offset)
            : countTo(event.block, printed, event.offset, droppedNote)
          // Lines a read printed already, as the close's does before their event comes.
          yield* printFrom(event.block, printed, event.offset, event.lines)
          printed.at = envelope.sequence
        }
        yield* SubscriptionRef.set(taken, envelope.sequence)
      })

    const fiber = yield* client.Events({ session }).pipe(
      Stream.runForEach((envelope) => one.withPermit(take(envelope))),
      Effect.ignore,
      Effect.ensuring(SubscriptionRef.set(taken, Number.POSITIVE_INFINITY)),
      Effect.forkScoped,
    )

    /** What each block held, by its id, as the close started. */
    const held = new Map<BlockId, Held>()

    /**
     * Learns what each block holds; then, once the log has taken every
     * event the session logged before now, and if any was dropped, prints
     * what each block holds that the log has not printed: its events were
     * dropped, or are yet to come, and the log takes each line once.
     */
    const catchUp = Effect.gen(function* () {
      const view = yield* client.GetSession({ session })
      for (const summary of view.blocks) {
        // A display block has no lifecycle, and no run.
        if (summary.class === "display") continue
        const { block, status } = summary
        const read = yield* Effect.result(client.GetBlock({ session, block, logLimit: 0 }))
        const log = Result.isSuccess(read) ? logOfView(read.success) : undefined
        if (log === undefined) continue
        held.set(block, { run: log.run, total: log.total, running: status._tag === "Running" })
      }
      const { sequence } = view
      if (sequence === undefined) return
      yield* SubscriptionRef.changes(taken).pipe(
        Stream.takeUntil((at) => at >= sequence),
        Stream.runDrain,
      )
      yield* one.withPermit(
        Effect.gen(function* () {
          if (jumped === undefined) return
          for (const [block, { run, total }] of held) {
            const printed = yield* printedOf(block, run)
            yield* readUpTo(block, printed, total)
            printed.at = sequence
          }
        }),
      )
    })

    /** How many lines of `block` the log has not printed of what it held as the close started, if it can count them. */
    const unprinted = (block: BlockId): number | undefined => {
      const was = held.get(block)
      const printed = printing.get(block)
      if (was === undefined || was.running || (printed !== undefined && printed.run !== was.run))
        return undefined
      return was.total - (printed?.next ?? 0)
    }

    return {
      close: Effect.gen(function* () {
        const draining = yield* Effect.forkChild(
          catchUp.pipe(
            Effect.ignore,
            Effect.ensuring(Effect.ignore(client.CloseSession({ session }))),
            Effect.andThen(Fiber.join(fiber)),
          ),
        )
        const drained = yield* Effect.timeoutOption(Fiber.join(draining), LOG_DRAIN_MILLIS)
        if (Option.isSome(drained)) return
        // Interrupted, the drain still closes the session.
        yield* Fiber.interrupt(draining)
        yield* Fiber.interrupt(fiber)
        for (const block of new Set([...held.keys(), ...printing.keys()])) {
          const count = unprinted(block)
          if (count === undefined || count > 0) yield* print(block, stoppedNote(count))
        }
      }),
    }
  })

const failedCase = (name: string, started: bigint, message: string) =>
  Effect.map(millisSince(started), (durationMillis): TestCaseReport => ({
    name,
    outcome: "failed",
    durationMillis,
    message,
    steps: [],
    assertions: [],
  }))

/** The in-process client, as the commands a test case sends. */
const caseClientOf = (client: EngineClient): CaseClient => ({
  GetDocument: (payload) => client.GetDocument(payload),
  SetValues: (payload) => client.SetValues(payload),
  RunBlock: (payload) => client.RunBlock(payload),
  WaitForBlock: (payload) => client.WaitForBlock(payload),
  CancelBlock: (payload) => client.CancelBlock(payload),
  GetBlock: (payload) => client.GetBlock(payload),
  GetOutputs: (payload) => client.GetOutputs(payload),
  ActOnCredential: (payload) => client.ActOnCredential(payload),
  ReadEvents: (payload) => client.ReadEvents(payload),
})

/**
 * Opens a test case's session as `runbooks test` does: in an engine of its
 * own over a temporary folder, removed when the scope closes, through the
 * in-process client, as the person.
 */
const openInProcess =
  <R extends Registry>(options: RunOptions<R>, loaded: Loaded) =>
  (env: Readonly<Record<string, string>>, envPrefixes: ReadonlyMap<BlockId, string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const folder = yield* Effect.acquireRelease(
        fs
          .mkdtemp("runbooks-test-")
          .pipe(Effect.tap((dir) => Effect.sync(() => options.atOnce?.folders.add(dir)))),
        (dir) =>
          Effect.ignore(fs.rm(dir, { recursive: true, force: true })).pipe(
            Effect.andThen(Effect.sync(() => options.atOnce?.folders.delete(dir))),
          ),
      )
      const environment = { ...options.env, ...env }
      const engine = yield* Layer.build(engineFor(options, folder, environment, envPrefixes))
      // The client has a scope of its own, which closes after the session's
      // close below. effect hands each chunk of a stream on in a fiber of the
      // client's scope, and a closing scope starts none: in the case's scope,
      // closing as the session closes, the log stream would never take
      // SessionClosed, and would wait out LOG_DRAIN_MILLIS.
      const clientScope = yield* Scope.fork(yield* Effect.scope, "sequential")
      const client = yield* makeInProcessClient("person").pipe(
        Effect.provide(engine),
        Scope.provide(clientScope),
      )
      const opened = yield* client.OpenSession({ path: loaded.file })
      if (opened._tag === "Invalid")
        return Result.fail(opened.errors.map((e) => e.message).join("\n"))
      const { session, trust } = opened.session
      // Closing the session cancels what still runs, and ends the log stream
      // once its last lines are printed. With --verbose the log closes it, as
      // it reads what it missed from the blocks, which a closed session has not.
      const logs = options.verbose
        ? yield* streamLogs(client, session, (block, text) =>
            // A terminal draws these lines: the report's marks, and its colors kept, as for a failed step's log.
            options.log(`${markedOneLine(loaded.label)} ${block} | ${markedKeepingColour(text)}`),
          )
        : undefined
      yield* Effect.addFinalizer(() =>
        logs === undefined ? Effect.ignore(client.CloseSession({ session })) : logs.close,
      )
      const trusted = yield* client.TrustSession({ session, hash: trust.hash })
      if (trusted._tag !== "Trusted") return Result.fail("The runbook changed while it was opened.")
      return Result.succeed({
        client: caseClientOf(client),
        session,
        generated: path.join(folder, "working", session, "generated"),
      })
    })

/**
 * What the test cases of one runbook share about its configuration errors:
 * those its session's document lists, from the first case to open a session,
 * and which sets of them a failed case has listed, so the rest need not. A
 * set is the errors a case leaves unexpected (`unexpectedBlocks`), whichever
 * steps leave them, named by the blocks they are in.
 */
interface SharedErrors {
  errors: DocumentErrors | undefined
  readonly listed: Set<string>
}

/**
 * The blocks a test case's `config_error` steps name, by index: each expects
 * the errors of the blocks with its id. And the ids of those steps that
 * name no block, each once, in step order.
 */
function namedForErrors(
  document: RunbookDocument,
  steps: ReadonlyArray<Step>,
): { readonly named: ReadonlySet<number>; readonly missing: ReadonlyArray<string> } {
  const named = new Set<number>()
  const missing = new Set<string>()
  for (const step of steps) {
    if (step.expect !== "config_error") continue
    const nodes = nodesNamed(document, step.block)
    if (nodes.length === 0) missing.add(step.block)
    for (const node of nodes) named.add(node.index)
  }
  return { named, missing: [...missing] }
}

/**
 * The misconfigured blocks of the document, each with the errors no step
 * expects: all of an unnamed block's, and of a named one's the error that
 * counts the rest (`MAX_ERRORS`), which stands for blocks no step is known
 * to name. A block with none left is left out.
 */
function unexpectedBlocks(
  misconfigured: ReadonlyArray<MisconfiguredBlock>,
  named: ReadonlySet<number>,
): ReadonlyArray<MisconfiguredBlock> {
  return misconfigured.flatMap((block) => {
    const errors = named.has(block.index)
      ? block.errors.filter((error) => error.rest !== undefined)
      : block.errors
    return errors.length === 0 ? [] : [{ ...block, errors }]
  })
}

/**
 * Names the errors `left` holds, in document order: each block's index, and
 * `r` when the error that counts the rest is one of them. Two cases that
 * leave the same errors have the same name, whichever steps leave them.
 */
const setOf = (left: ReadonlyArray<MisconfiguredBlock>): string =>
  left
    .map(
      ({ index, errors }) =>
        `${index}${errors.some((error) => error.rest !== undefined) ? "r" : ""}`,
    )
    .join(",")

/** One test case, begun at `started`, as `runCase` runs it. */
const runCaseFrom = <R extends Registry, E, Q>(
  started: bigint,
  options: CaseOptions<R>,
  loaded: Loaded,
  test: TestCase,
  open: OpenCase<E, Q>,
  shared: SharedErrors,
) =>
  Effect.gen(function* () {
    const notBuilt = notBuiltForFile(loaded.testFile) ?? notBuiltForCase(test)
    if (notBuilt !== undefined) return yield* failedCase(test.name, started, notBuilt)
    // As today's runner: every input is drawn before anything runs.
    const answers = yield* Effect.result(answersOf(options.fuzzSeed, loaded, test))
    if (Result.isFailure(answers)) return yield* failedCase(test.name, started, answers.failure)

    // The test file is beside the runbook: the token is that folder.
    const env = yield* Effect.result(expandedEnv(test.env ?? {}, path.dirname(loaded.file)))
    if (Result.isFailure(env)) return yield* failedCase(test.name, started, env.failure)
    const opened = yield* open(env.success, envPrefixesOf(test))
    if (Result.isFailure(opened)) return yield* failedCase(test.name, started, opened.failure)
    const { client, session, generated } = opened.success
    const misconfigured = (yield* client.GetDocument({ session })).blocks.flatMap((block) =>
      block._tag === "Misconfigured" ? [block] : [],
    )
    if (misconfigured.length > 0) {
      const errors = (shared.errors ??= documentErrors(misconfigured, loaded.file))
      // A `config_error` step expects its own block's errors and no other's.
      const { named, missing } = namedForErrors(loaded.document, test.steps ?? [])
      const left = unexpectedBlocks(misconfigured, named)
      if (left.length > 0) {
        const unexpected = named.size === 0 ? errors : documentErrors(left, loaded.file)
        const set = setOf(left)
        const message = failedOnErrors(unexpected, shared.listed.has(set), kindsOf(left), missing)
        shared.listed.add(set)
        return yield* failedCase(test.name, started, message)
      }
    }
    const configErrors = new Map(
      misconfigured.map(
        (block) => [block.index, block.errors.map((error) => error.message)] as const,
      ),
    )
    const invalidInputs = new Map<BlockId, ReadonlyArray<string>>()
    for (const [id, values] of answers.success) {
      const set = yield* client.SetValues({ session, block: toBlockId(id), values })
      const refused = Object.entries(set.rejected)
      if (refused.length > 0)
        return yield* failedCase(
          test.name,
          started,
          refused.map(([field, why]) => `inputs ${id}.${field}: ${why}`).join("\n"),
        )
      // Taken, but invalid: not a failure, since a step may expect the form
      // to fail. The steps it stops say so.
      const invalid = Object.keys(values).flatMap((field) =>
        Object.hasOwn(set.errors, field)
          ? [`The test's input ${id}.${field} is invalid: ${set.errors[field]}`]
          : [],
      )
      if (invalid.length > 0) invalidInputs.set(toBlockId(id), invalid)
    }
    if (options.verbose && answers.success.size > 0)
      for (const line of yield* inputLines(
        client,
        session,
        loaded.label,
        test.name,
        answers.success,
      ))
        yield* options.log(line)

    const s: Session = {
      client,
      session,
      document: loaded.document,
      configErrors,
      generated,
      timeout: timeoutMillis(loaded.testFile.settings?.timeout),
      stop: options.stop,
      invalidInputs,
      named: new Set(
        Object.keys(test.inputs ?? {}).map((key) => toBlockId(key.slice(0, key.indexOf(".")))),
      ),
    }

    const implicit = test.steps === undefined || test.steps === null || test.steps.length === 0
    const steps = implicit ? everyBlock(loaded) : test.steps
    const reports: StepReport[] = []
    let failure: string | undefined
    for (const step of steps) {
      if (yield* Deferred.isDone(options.stop)) {
        failure = "Stopped by Ctrl-C or SIGTERM."
        break
      }
      const report = yield* runStep(
        s,
        step,
        loaded.targets.get(step.block),
        options.verbose,
        implicit,
      )
      const assertions = report.passed && step.assertions ? yield* checkAll(s, step.assertions) : []
      reports.push({ ...report, assertions })
      if (!report.passed) {
        failure = `${step.block}: ${report.message ?? `expected ${report.expected}, got ${report.actual}`}`
        break
      }
      const failed = assertions.find((a) => !a.passed)
      if (failed !== undefined) {
        failure = `${step.block}: ${failed.type}: ${failed.message ?? "failed"}`
        break
      }
    }
    const assertions =
      failure === undefined && test.assertions ? yield* checkAll(s, test.assertions) : []
    const failedAssertion = assertions.find((a) => !a.passed)
    if (failure === undefined && failedAssertion !== undefined)
      failure = `${failedAssertion.type}: ${failedAssertion.message ?? "failed"}`
    return {
      name: test.name,
      outcome: failure === undefined ? "passed" : "failed",
      durationMillis: yield* millisSince(started),
      ...(failure === undefined ? {} : { message: failure }),
      steps: reports,
      assertions,
    } satisfies TestCaseReport
  })

/**
 * One test case, in the session `open` gives it: its inputs entered, then
 * each step in order, then its assertions. However it ends, its report
 * says how, with the time it ran from its start; the session closes with
 * the scope.
 */
export const runCase = <R extends Registry, E, Q>(
  options: CaseOptions<R>,
  loaded: Loaded,
  test: TestCase,
  open: OpenCase<E, Q>,
  shared: SharedErrors = { errors: undefined, listed: new Set() },
): Effect.Effect<TestCaseReport, never, FileSystem | Exclude<Q, Scope.Scope>> =>
  Effect.flatMap(Clock.monotonicTimeNanos, (started) =>
    runCaseFrom(started, options, loaded, test, open, shared).pipe(
      Effect.scoped,
      // Anything the engine or the file system refuses fails this test case, not the run.
      Effect.catchCause((cause) =>
        failedCase(test.name, started, `runbooks test could not run it: ${Cause.pretty(cause)}`),
      ),
    ),
  )

/**
 * Runs the runbook's test cases, in order, each in a fresh engine. After
 * Ctrl-C or SIGTERM, the test cases not started are reported skipped.
 */
export const runTests = <R extends Registry>(
  options: RunOptions<R>,
  loaded: Loaded,
  tests: ReadonlyArray<TestCase>,
): Effect.Effect<
  ReadonlyArray<TestCaseReport>,
  never,
  FileSystem | BoilerplateRenderer | GitClient | Exclude<ServicesOf<R>, Scope.Scope>
> =>
  Effect.gen(function* () {
    const reports: TestCaseReport[] = []
    const shared: SharedErrors = { errors: undefined, listed: new Set() }
    for (const test of tests) {
      if (yield* Deferred.isDone(options.stop)) {
        reports.push({
          name: test.name,
          outcome: "skipped",
          durationMillis: 0,
          message: "Not run: stopped by Ctrl-C or SIGTERM.",
          steps: [],
          assertions: [],
        })
        continue
      }
      reports.push(yield* runCase(options, loaded, test, openInProcess(options, loaded), shared))
    }
    return reports
  })
