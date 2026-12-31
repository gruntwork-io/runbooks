import path from "node:path"
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Order,
  Random,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect"
import type { Rpc } from "effect/rpc"
import {
  type BlockClass,
  BlockId,
  ifClass,
  type NeverStarted,
  ViewFailed,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { EnvPrefix } from "@runbooks/blocks-core/given"
import type { Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import type { Registry, ServicesOf } from "@runbooks/blocks-core/registry"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import { describeShowCondition, enclosingConditions } from "@runbooks/core/document/showCondition"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type BlockView,
  canRunOf,
  credentialOf,
  type DocumentBlock,
  type DocumentView,
  type EngineClient,
  type EngineCommand,
  type EventEnvelope,
  fieldsOf,
  type FieldView,
  Forbidden,
  LIMITS,
  type LogLine,
  logOf,
  outputsOf,
  type RunId,
  type SessionId,
  statusOf,
} from "@runbooks/core/protocol"
import type { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { GitClient } from "@runbooks/core/services/GitClient"
import { errorMessage } from "@runbooks/core/errors/message"
import { said as shortened } from "@runbooks/core/domain/boilerplate/said"
import { cutText } from "@runbooks/core/cut-text"
import { providerWords } from "@runbooks/core/credential/lifecycle"
import {
  markedInvisible,
  markedKeepingColour,
  markedOneLine,
} from "@runbooks/core/document/invisible"
import { FileSystem, temporaryFolder } from "@runbooks/core/services/FileSystem"
import { NoSavedSessions } from "@runbooks/core/sessionStore"
import { STOPPED_BY } from "./cliFailure.ts"
import type {
  AssertionReport,
  AssertionType,
  ExpectedStatus,
  StepActual,
  StepReport,
  TestCaseReport,
} from "./contract.ts"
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
  decodeBlockId,
  expandEnvValue,
  externalBecause,
  isFuzzInput,
  millisOfDuration,
  type Step,
  type Target,
  targetNamed,
  type TestCase,
  type TestFile,
} from "./testFile.ts"

interface CaseOptions<R extends Registry> {
  readonly registry: R
  readonly verbose: boolean
  readonly stop: Deferred.Deferred<void>
  readonly fuzzSeed: string
  readonly log: (line: string) => Effect.Effect<void>
}

interface RunOptions<R extends Registry> extends CaseOptions<R> {
  readonly appVersion: string
  readonly env: Readonly<Record<string, string>>
  readonly credentialProviders: Layer.Layer<CredentialProviders, never, FileSystem>
}

type CaseCommand =
  | "GetDocument"
  | "SetValues"
  | "RunBlock"
  | "WaitForBlock"
  | "CancelBlock"
  | "GetBlock"
  | "GetOutputs"
  | "ActOnCredential"

type CommandOf<Tag extends EngineCommand["_tag"]> = Rpc.ExtractTag<EngineCommand, Tag>

interface Undelivered {
  readonly _tag: string
}

const isForbidden = Schema.is(Forbidden)

export type CaseClient = {
  readonly [Tag in CaseCommand]: (
    payload: Rpc.PayloadConstructor<CommandOf<Tag>>,
  ) => Effect.Effect<Rpc.Success<CommandOf<Tag>>, Rpc.Error<CommandOf<Tag>> | Undelivered>
}

type LogCommand = "GetSession" | "GetBlock" | "CloseSession"

export type LogClient = {
  readonly [Tag in LogCommand]: (
    payload: Rpc.PayloadConstructor<CommandOf<Tag>>,
  ) => Effect.Effect<Rpc.Success<CommandOf<Tag>>, Rpc.Error<CommandOf<Tag>> | Undelivered>
} & {
  readonly Events: (
    payload: Rpc.PayloadConstructor<CommandOf<"Events">>,
  ) => Stream.Stream<EventEnvelope, Rpc.Error<CommandOf<"Events">> | Undelivered>
}

export interface CaseSession {
  readonly client: CaseClient
  readonly session: SessionId
  readonly generated: string
}

type OpenCase<E, R> = (
  env: Readonly<Record<string, string>>,
  envPrefixes: ReadonlyMap<BlockId, EnvPrefix>,
) => Effect.Effect<Result.Result<CaseSession, string>, E, R | Scope.Scope>

export interface Loaded {
  readonly file: string
  readonly label: string
  readonly targets: ReadonlyMap<BlockId, Target>
  readonly testFile: TestFile
}

const DEFAULT_TIMEOUT_MILLIS = 5 * 60 * 1000
const CANCEL_WAIT_MILLIS = 10_000
const CREDENTIAL_WAIT_MILLIS = 30_000
const REPORTED_LOG_LINES = 200
const MAX_ASSERTED_FILE_BYTES = 1024 * 1024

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

const toBlockId = Schema.decodeSync(BlockId)

interface Answers {
  readonly as: string
  readonly values: Readonly<Record<string, FieldValue>>
  readonly draws: Map<string, (field: FieldView) => Effect.Effect<FieldValue, string>>
}

const answersOf = (fuzzSeed: string, loaded: Loaded, test: TestCase) =>
  Effect.gen(function* () {
    const answers = new Map<BlockId, Answers>()
    for (const [key, input] of Object.entries(test.inputs ?? {})) {
      if (input === null) continue
      const draw = (field?: FieldView): Effect.Effect<FieldValue, string> =>
        isFuzzInput(input)
          ? fuzzValue(input.fuzz, field).pipe(
              Random.withSeed(JSON.stringify([fuzzSeed, loaded.label, test.name, key])),
              Effect.mapError(({ message }) => `inputs ${key}: ${message}`),
            )
          : Effect.succeed(input)
      const value = yield* draw()
      const dot = key.indexOf(".")
      const as = key.slice(0, dot)
      const block = decodeBlockId(as)
      if (Option.isNone(block))
        return yield* Effect.fail(`inputs ${key}: The runbook has no block with the id "${as}".`)
      const name = key.slice(dot + 1)
      const answered: Answers = answers.get(block.value) ?? { as, values: {}, draws: new Map() }
      if (isFuzzInput(input) && (input.fuzz.type === "list" || input.fuzz.type === "map"))
        answered.draws.set(name, draw)
      else answered.draws.delete(name)
      answers.set(block.value, { ...answered, values: { ...answered.values, [name]: value } })
    }
    return answers
  })

/** Only the open form knows its fields' types, so a fuzzed list or map is drawn again for its field. */
const enterAnswers = (client: CaseClient, session: SessionId, block: BlockId, answers: Answers) =>
  Effect.gen(function* () {
    const set = yield* client.SetValues({ session, block, values: answers.values })
    if (answers.draws.size === 0) return { answers, set }
    const redrawn: Array<readonly [string, FieldValue]> = []
    for (const field of fieldsOf(yield* client.GetBlock({ session, block, logLimit: 0 }))) {
      const draw = answers.draws.get(field.name)
      if (draw !== undefined && (field.type === "list" || field.type === "map"))
        redrawn.push([field.name, yield* draw(field)])
    }
    if (redrawn.length === 0) return { answers, set }
    const values = { ...answers.values, ...Object.fromEntries(redrawn) }
    return {
      answers: { ...answers, values },
      set: yield* client.SetValues({ session, block, values }),
    }
  })

interface Ended {
  readonly actual: StepActual
  readonly message?: string | undefined
  readonly exitCode?: number
  readonly neverStarted?: NeverStarted
  readonly view?: BlockView
}

const namesOf = (fields: ReadonlyArray<string>): string => fields.map(shortened).join(", ")

function waitingFor(blocker: Blocker): string {
  switch (blocker._tag) {
    case "Untrusted":
      return "trust"
    case "Unsubmitted":
    case "WaitingFor":
      return blocker.block
    case "EmptyInput":
      return `a value for ${shortened(blocker.input)} in ${blocker.block}`
    case "Exclusive":
      return `${blocker.block} to finish`
    case "TargetUnreachable":
      return `${blocker.block} to reach its ${blocker.role} target`
    default: {
      const unhandled: never = blocker
      throw new Error(`runbooks test has no words for the blocker ${JSON.stringify(unhandled)}.`)
    }
  }
}

function waitingWords(blocker: Blocker): string {
  if (blocker._tag !== "TargetUnreachable") return waitingFor(blocker)
  const { block, role, label, noun, why, message } = blocker
  const said = message === undefined ? "" : `: ${shown(message)}`
  return `${block} to reach the ${label ?? role} ${noun ?? "target"}${why === undefined ? "" : `, ${why}`}${said}`
}

function endedAs(view: BlockView, errors: ReadonlyArray<string>): Ended {
  const status = statusOf(view)
  if (status !== undefined) return endedWith(status, view, errors)
  return errors.length > 0
    ? { actual: "config_error", message: errors[0], view }
    : { actual: "success", view }
}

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
      return { actual: "fail", message: `Needs input: ${namesOf(status.fields)}`, view }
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
            ...(error.neverStarted === undefined ? {} : { neverStarted: error.neverStarted }),
            view,
          }
        case "CredentialError":
          return { actual: "fail", message: credentialFailure(error), view }
        case "TaskBlocked":
          return { actual: "blocked", message: `Waiting for ${error.by.join(", ")}`, view }
        case "PropError":
          return { actual: "fail", message: `\`${error.prop}\` ${error.message}`, view }
        case "PathOutsideRoot":
          return { actual: "fail", message: error.message, view }
      }
    }
  }
}

function readiness(view: BlockView, errors: ReadonlyArray<string>): Ended {
  const can = canRunOf(view)
  switch (can?._tag) {
    case "Ready":
      return { actual: "ready", view }
    case "NeedsInput":
    case "Blocked":
    case "Starting":
    case "Running":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
    case undefined:
      return endedAs(view, errors)
    default: {
      const unhandled: never = can
      throw new Error(`runbooks test has no result for canRun ${JSON.stringify(unhandled)}.`)
    }
  }
}

type InvalidInputs = ReadonlyMap<BlockId, ReadonlyArray<string>>

function withInvalidInputs(ended: Ended, block: BlockId, invalid: InvalidInputs): Ended {
  const { view } = ended
  const status = statusOf(view)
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
  readonly document: DocumentView
  readonly configErrors: ReadonlyMap<number, ReadonlyArray<string>>
  readonly generated: string
  readonly timeout: number
  readonly stop: Deferred.Deferred<void>
  readonly invalidInputs: InvalidInputs
  readonly named: ReadonlySet<BlockId>
}

/** Monotonic: a wall clock set back mid-run gives a negative duration, which the schema refuses. */
export const millisSince = (started: bigint): Effect.Effect<number> =>
  Effect.map(Clock.monotonicTimeNanos, (now) => Number((now - started) / 1_000_000n))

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

interface Settled {
  readonly view: BlockView
  readonly why: "timedOut" | "stopped" | undefined
}

const settleCredential = (s: Session, block: BlockId) =>
  Effect.gen(function* () {
    const outcome = yield* waitFor(s, block, CREDENTIAL_WAIT_MILLIS)
    if (typeof outcome !== "string") return { view: outcome, why: undefined } satisfies Settled
    const view = yield* s.client.GetBlock({ session: s.session, block })
    return { view, why: outcome } satisfies Settled
  })

function credentialEnded({ view, why }: Settled, errors: ReadonlyArray<string>): Ended {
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

type CredentialFailure = Extract<
  Extract<BlockStatus, { readonly _tag: "Failed" }>["error"],
  { readonly _tag: "CredentialError" }
>

function credentialFailure(error: CredentialFailure): string {
  return markedInvisible(`${error.kind}: ${error.message}`)
}

const shown = (words: string): string => markedInvisible(providerWords(words))

function signedIn(ended: Ended, expect: ExpectedStatus): Ended {
  const credential = credentialOf(ended.view)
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

function noLogin(view: BlockView): Ended {
  const state = credentialOf(view)
  const why =
    state?._tag === "SignedOut" && state.lastError !== undefined
      ? ` ${credentialFailure(state.lastError)}`
      : ""
  return { actual: "skip", message: `No login was found to sign in with.${why}`, view }
}

function runsNothing(kind: BlockClass): boolean {
  switch (kind) {
    case "display":
      return true
    case "form":
    case "task":
    case "credential":
      return false
  }
}

const decodeViewFailed = Schema.decodeUnknownOption(ViewFailed)

function whyNotShown(view: BlockView): string | undefined {
  const viewData = ifClass(view, "display")?.viewData
  switch (viewData?._tag) {
    case "Read":
      return viewData.passed === true
        ? undefined
        : Option.getOrUndefined(decodeViewFailed(viewData.data))?.message
    case "ReadFailed":
      return "What the block shows could not be read."
    case undefined:
    case "Waiting":
    case "Reading":
    case "TooLarge":
    case "SessionFull":
    case "Unencodable":
    case "TookTooLong":
      return undefined
  }
}

function mayHaveLog(kind: BlockClass | undefined): boolean {
  switch (kind) {
    case "task":
    case undefined:
      return true
    case "display":
    case "form":
    case "credential":
      return false
  }
}

const isExternal = (node: DocumentBlock): boolean =>
  node._tag === "Configured" && externalBecause(node.effects) !== undefined

const runBlock = (
  s: Session,
  step: Step,
  target: Target | undefined,
  node: DocumentBlock,
): Effect.Effect<Ended, Undelivered> =>
  Effect.gen(function* () {
    const expect = step.expect ?? DEFAULT_EXPECT
    const block = toBlockId(step.block)
    const errors = s.configErrors.get(node.index) ?? []
    if (ifClass(node, "credential") !== undefined) {
      const looked = yield* settleCredential(s, block)
      const state = credentialOf(looked.view)?._tag
      if (state === "Found") {
        yield* s.client.ActOnCredential({ session: s.session, block, action: { _tag: "Confirm" } })
        const checked = yield* settleCredential(s, block)
        const after = credentialOf(checked.view)
        if (after?._tag === "SignedOut" && after.lastError !== undefined)
          return {
            actual: "fail",
            message: credentialFailure(after.lastError),
            view: checked.view,
          } satisfies Ended
        return signedIn(credentialEnded(checked, errors), expect)
      }
      if (state === "SignedOut") return noLogin(looked.view)
      return signedIn(credentialEnded(looked, errors), expect)
    }
    if (expect === "skip") return { actual: "skip" } satisfies Ended
    if (runsNothing(node.class)) {
      const shows = errors.length > 0 ? undefined : yield* showing(s, node, block, expect)
      if (shows !== undefined) return shows
      const outcome = yield* waitFor(s, block, s.timeout)
      const view =
        typeof outcome === "string"
          ? yield* s.client.GetBlock({ session: s.session, block })
          : outcome
      const ended = endedAs(view, errors)
      if (ended.actual !== "success") return ended
      if (view.hidden === true) return hiddenEnd(view)
      if (outcome === "timedOut")
        return {
          actual: "timeout",
          message: `What the block shows took longer than ${s.timeout} ms.`,
          view,
        } satisfies Ended
      const message = whyNotShown(view)
      return message === undefined ? ended : ({ actual: "fail", message, view } satisfies Ended)
    }
    const task = ifClass(node, "task")
    if (isExternal(node)) {
      const shows = task === undefined ? undefined : yield* showing(s, task, block, expect)
      return shows ?? readiness(yield* s.client.GetBlock({ session: s.session, block }), errors)
    }
    if (step.set_outputs !== undefined) {
      const fieldOf = (output: string) => target?.outputFields.get(output) ?? output
      const given = Object.entries(step.set_outputs)
      const { rejected } = yield* s.client.SetValues({
        session: s.session,
        block,
        values: Object.fromEntries(given.map(([output, value]) => [fieldOf(output), value])),
      })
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
    if (task !== undefined) {
      const shows = yield* showing(s, task, block, expect)
      if (shows !== undefined) return shows
    }
    const result = yield* s.client
      .RunBlock({
        session: s.session,
        block,
        ...(step.answer === undefined ? {} : { answer: { choice: step.answer, ahead: true } }),
      })
      .pipe(Effect.catchIf(isForbidden, (forbidden) => Effect.succeed(forbidden)))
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
      case "Asked": {
        const view = yield* s.client.GetBlock({ session: s.session, block })
        const question = ifClass(view, "task")?.question
        const given = (question?.choices ?? []).flatMap((choice) =>
          "effects" in choice && externalBecause(choice.effects ?? []) !== undefined
            ? []
            : [choice.key],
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
            return { ...ended, message: `Waiting for ${reason.by.map(waitingWords).join(", ")}` }
          }
          case "NeedsInput":
            return { actual: "fail", message: `Needs input: ${namesOf(reason.fields)}`, view }
          case "NeedsReview":
            return {
              actual: "fail",
              message: `Needs review: ${namesOf(reason.unreviewed)}`,
              view,
            }
          case "AlreadyRunning":
            return { actual: "fail", message: "The block is already running.", view }
          case "Stopped":
            return {
              actual: "fail",
              message: `The block was stopped before it started, by a ${reason.action}.`,
              view,
            }
          case "AlreadyDone":
            return endedAs(view, errors)
          case "Hidden":
            return hiddenEnd(view)
          case "NextRunChanged":
            return { actual: "fail", message: "The block's next run changed.", view }
          case "ValueChanged":
            return {
              actual: "fail",
              message: "A value the block uses changed before its run could start.",
              view,
            }
          case "ValuesRejected":
            return {
              actual: "fail",
              message: `The block didn't take the values of: ${namesOf(Object.keys(reason.rejected))}`,
              view,
            }
          case "NextFilesChanged":
            return { actual: "fail", message: "The block's next files changed.", view }
          case "OpenedByAgent":
            return { actual: "fail", message: reason.message, view }
          case "OutputChanged":
            return { actual: "fail", message: "A file the block writes changed.", view }
          case "QuestionGone":
            return { actual: "fail", message: "The question the run asked is gone.", view }
          case "QuestionUnchecked":
            return {
              actual: "fail",
              message: "Runbooks couldn't tell in time whether the block's question still holds.",
              view,
            }
          case "ReplyOnly":
            return {
              actual: "fail",
              message: `The block takes answer: ${step.answer} only as a person's reply: it does more than the block declares.`,
              view,
            }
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

const hiddenEnd = (view: BlockView): Ended => ({
  actual: "hidden",
  message: view.hiddenBy ?? "The block is hidden.",
  view,
})

const showing = (s: Session, node: DocumentBlock, block: BlockId, expect: ExpectedStatus) =>
  Effect.gen(function* () {
    const view = yield* s.client.GetBlock({ session: s.session, block, logLimit: 0 })
    if (view.hidden === true) return hiddenEnd(view)
    if (expect !== "hidden") return undefined
    return { actual: "shown", message: whyShown(s.document, node, view), view } satisfies Ended
  })

function whyShown(document: DocumentView, node: DocumentBlock, view: BlockView): string {
  if (ifClass(view, "task")?.heldInView === true) return "It shows only while it runs."
  if ("showWhen" in node && node.showWhen !== undefined)
    return `It shows only when ${describeShowCondition(node.showWhen)}, and that holds now.`
  return enclosingConditions(document).has(node.index)
    ? "Every block around it shows it."
    : "It has no showWhenBlock and is inside no block that hides it."
}

const MAX_INPUT_CHARS = 80

const inputShown = (value: FieldValue): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return markedOneLine(
    text.length > MAX_INPUT_CHARS ? `${cutText(text, MAX_INPUT_CHARS - 3)}...` : text,
  )
}

const inputLines = (
  client: CaseClient,
  session: SessionId,
  label: string,
  testName: string,
  answers: ReadonlyMap<BlockId, Answers>,
) =>
  Effect.gen(function* () {
    const entries: Array<readonly [string, string]> = []
    for (const [id, { as, values }] of answers) {
      const view = yield* client.GetBlock({ session, block: id, logLimit: 0 })
      const fields = fieldsOf(view)
      for (const [name, value] of Object.entries(values))
        entries.push([
          `${as}.${name}`,
          fields.find((field) => field.name === name)?.sensitive === false
            ? inputShown(value)
            : "<redacted>",
        ])
    }
    const prefix = markedOneLine(label)
    return [
      `${prefix} --- Test Inputs: ${markedOneLine(testName)} ---`,
      ...entries
        .sort(Order.mapInput(Order.String, ([key]) => key))
        .map(([key, value]) => `${prefix}   ${markedOneLine(key)} = ${value}`),
    ]
  })

const logLinesOf = (s: Session, block: BlockId) =>
  Effect.gen(function* () {
    const log = logOf(yield* s.client.GetBlock({ session: s.session, block, logLimit: 0 }))
    const total = log?.total ?? 0
    if (total === 0) return undefined
    const page = yield* s.client.GetBlock({
      session: s.session,
      block,
      logOffset: Math.max(0, total - REPORTED_LOG_LINES),
      logLimit: REPORTED_LOG_LINES,
    })
    return (logOf(page)?.lines ?? []).map((line) => line.text).join("\n")
  })

function verdict(
  step: Step,
  expect: ExpectedStatus,
  ended: Ended,
  errors: ReadonlyArray<string>,
  implicit: boolean,
) {
  if (implicit && ended.actual === "hidden") return { passed: true, message: ended.message }
  const because = ended.message === undefined ? "" : `: ${ended.message}`
  if (ended.actual !== expect)
    return { passed: false, message: `Expected ${expect}, got ${ended.actual}${because}` }
  if (expect === "fail") {
    const { exitCode, neverStarted } = ended
    if (neverStarted !== undefined && neverStarted.why !== "refused")
      return {
        passed: false,
        message: `Expected the script to fail, but it never started${because}`,
      }
    if (step.exit_code !== undefined && exitCode !== step.exit_code)
      return {
        passed: false,
        message: `Expected exit code ${step.exit_code}, ${exitCode === undefined ? "but the block failed without one" : `got ${exitCode}`}${because}`,
      }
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

const OUTPUT_REFERENCE = /^outputs\.([^.]+)\.(.+)$/u

function outputOf<A>(
  outputs: Readonly<Record<string, Readonly<Record<string, A>>>>,
  block: string,
  key: string,
): A | undefined {
  const written = Object.hasOwn(outputs, block) ? outputs[block] : undefined
  return written !== undefined && Object.hasOwn(written, key) ? written[key] : undefined
}

const nodeNamed = (document: DocumentView, written: string): DocumentBlock | undefined => {
  const id = decodeBlockId(written)
  return Option.isNone(id) ? undefined : document.blocks.find((b) => b.id === id.value)
}

const nodesNamed = (document: DocumentView, id: string): ReadonlyArray<DocumentBlock> => {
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
        ...(ended.neverStarted === undefined ? {} : { neverStarted: ended.neverStarted }),
        durationMillis,
        ...(message === undefined ? {} : { message }),
        outputs: outputsOf(ended.view),
        ...(log === undefined ? {} : { log }),
        assertions: [],
      }))
    if (node === undefined)
      return yield* report(
        { actual: "missing" },
        false,
        `The runbook has no block with the id "${step.block}".`,
      )
    if (implicit && ifClass(node, "form") !== undefined && !s.named.has(toBlockId(step.block))) {
      const view = yield* s.client.GetBlock({
        session: s.session,
        block: toBlockId(step.block),
        logLimit: 0,
      })
      const status = ifClass(view, "form")?.status
      if (status?._tag === "NeedsInput")
        return yield* report(
          { actual: "skip", view },
          true,
          `Left as it is: the test's inputs don't name it, and it needs ${namesOf(status.fields)}. A block that reads it waits for it.`,
        )
    }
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
        const id = block === undefined ? undefined : Option.getOrUndefined(decodeBlockId(block))
        return id !== undefined && key !== undefined && outputOf(outputs, id, key) !== undefined
      })
      if (present.length > 0) {
        passed = false
        message = `Expected these outputs to be missing, but they are set: ${present.join(", ")}`
      }
    }
    const ran = ended.actual !== "skip" && ended.actual !== "missing"
    const hasLog = mayHaveLog(ended.view?.class)
    const log =
      ran && hasLog && (verbose || !passed)
        ? yield* logLinesOf(s, toBlockId(step.block))
        : undefined
    return yield* report(ended, passed, message, log)
  })

const assertion = (type: AssertionType, failure: string | undefined): AssertionResult =>
  failure === undefined ? { type, passed: true } : { type, passed: false, message: failure }

const check = (s: Session, a: Assertion) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const at = (p: string) => (path.isAbsolute(p) ? p : path.resolve(s.generated, p))
    const unreadable = (p: string, cause: unknown) => `${p} can't be read: ${errorMessage(cause)}`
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
      Effect.map(s.client.GetOutputs({ session: s.session }), (all) =>
        outputOf(all, toBlockId(block), key),
      )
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
            Effect.map((view) => Option.some(ifClass(view, "task")?.files ?? [])),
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

function envPrefixesOf(test: TestCase): ReadonlyMap<BlockId, EnvPrefix> {
  return new Map(
    (test.steps ?? []).flatMap((step) => {
      const block = Option.getOrUndefined(decodeBlockId(step.block))
      return step.env_prefix === undefined || block === undefined
        ? []
        : [[block, step.env_prefix] as const]
    }),
  )
}

const everyBlock = (document: DocumentView): ReadonlyArray<Step> =>
  document.blocks.flatMap((node) =>
    node.id === undefined
      ? []
      : [
          {
            block: node.idAsWritten ?? node.id,
            expect: isExternal(node) ? "skip" : DEFAULT_EXPECT,
          },
        ],
  )

const expandedEnv = (env: Readonly<Record<string, string>>, folder: string) =>
  Effect.gen(function* () {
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

export const engineFor = <R extends Registry>(
  options: Pick<RunOptions<R>, "registry" | "appVersion" | "credentialProviders">,
  folder: string,
  environment: Readonly<Record<string, string>>,
  envPrefixes: ReadonlyMap<BlockId, EnvPrefix>,
) =>
  serveEngine({
    registry: options.registry,
    appVersion: options.appVersion,
    workingFolders: path.join(folder, "working"),
    stateFolders: path.join(folder, "state"),
    processEnvironment: environment,
    blockTimeLimits: "ignore",
    formValues: "live",
    envPrefixes,
    machineLoginTargets: "ignore",
  }).pipe(
    Layer.provideMerge(DefaultSettings),
    Layer.provide(options.credentialProviders),
    Layer.provide(NoSavedSessions),
  )

const LOG_DRAIN_MILLIS = 5_000

export interface CaseLog {
  readonly close: Effect.Effect<void>
}

interface Printed {
  readonly run: RunId
  next: number
  at: number
}

interface Held {
  readonly run: RunId
  readonly total: number
  readonly running: boolean
}

const linesOf = (count: number) => (count === 1 ? "1 line" : `${count} lines`)

const droppedNote = (count: number) =>
  `[Runbooks dropped ${linesOf(count)} here: the block's log kept only its newest]`

const EARLIER_RUN_NOTE =
  "[Runbooks may have dropped lines here: the block's log kept only its newest run]"

const unreadNote = (count: number) =>
  `[runbooks test could not read ${linesOf(count)} here from the block's log]`

const stoppedNote = (count: number | undefined) =>
  `[Runbooks stopped waiting: ${count === undefined ? "lines" : linesOf(count)} of the log may be missing]`

/** One gap's lines take at most LIMITS.maxRunLogLines / LIMITS.maxLogLimit reads: two. */
export const streamLogs = (
  client: LogClient,
  session: SessionId,
  print: (block: BlockId, text: string) => Effect.Effect<void>,
): Effect.Effect<CaseLog, never, Scope.Scope> =>
  Effect.gen(function* () {
    const printing = new Map<BlockId, Printed>()
    let next = 0
    let jumped: number | undefined
    const taken = yield* SubscriptionRef.make(-1)
    const one = yield* Semaphore.make(1)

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
          const page = logOf(read.success)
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

    const held = new Map<BlockId, Held>()

    const catchUp = Effect.gen(function* () {
      const view = yield* client.GetSession({ session })
      for (const summary of view.blocks) {
        if (!mayHaveLog(summary.class)) continue
        const { block } = summary
        const read = yield* Effect.result(client.GetBlock({ session, block, logLimit: 0 }))
        const log = Result.isSuccess(read) ? logOf(read.success) : undefined
        if (log === undefined) continue
        held.set(block, {
          run: log.run,
          total: log.total,
          running: statusOf(summary)?._tag === "Running",
        })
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

const caseClientOf = (client: EngineClient): CaseClient => ({
  GetDocument: (payload) => client.GetDocument(payload),
  SetValues: (payload) => client.SetValues(payload),
  RunBlock: (payload) => client.RunBlock(payload),
  WaitForBlock: (payload) => client.WaitForBlock(payload),
  CancelBlock: (payload) => client.CancelBlock(payload),
  GetBlock: (payload) => client.GetBlock(payload),
  GetOutputs: (payload) => client.GetOutputs(payload),
  ActOnCredential: (payload) => client.ActOnCredential(payload),
})

const openInProcess =
  <R extends Registry>(options: RunOptions<R>, loaded: Loaded) =>
  (env: Readonly<Record<string, string>>, envPrefixes: ReadonlyMap<BlockId, EnvPrefix>) =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder("runbooks-test-")
      const environment = { ...options.env, ...env }
      const engine = yield* Layer.build(engineFor(options, folder, environment, envPrefixes))
      // Own scope: effect starts no fiber in a closing scope, so the log would miss SessionClosed.
      const clientScope = yield* Scope.fork(yield* Effect.scope, "sequential")
      const client = yield* makeInProcessClient("person").pipe(
        Effect.provide(engine),
        Scope.provide(clientScope),
      )
      const pinned = yield* client.ChangeSettings({ changes: { autoAccept: false } })
      if (pinned._tag !== "Changed")
        return Result.fail("The test run could not turn auto-accept off.")
      const opened = yield* client.OpenSession({ path: loaded.file })
      if (opened._tag === "Invalid")
        return Result.fail(opened.errors.map((e) => e.message).join("\n"))
      const { session, trust } = opened.session
      const logs = options.verbose
        ? yield* streamLogs(client, session, (block, text) =>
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

interface SharedErrors {
  errors: DocumentErrors | undefined
  readonly listed: Set<string>
}

function namedForErrors(
  document: DocumentView,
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

const setOf = (left: ReadonlyArray<MisconfiguredBlock>): string =>
  left
    .map(
      ({ index, errors }) =>
        `${index}${errors.some((error) => error.rest !== undefined) ? "r" : ""}`,
    )
    .join(",")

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
    const answers = yield* Effect.result(answersOf(options.fuzzSeed, loaded, test))
    if (Result.isFailure(answers)) return yield* failedCase(test.name, started, answers.failure)

    const env = yield* Effect.result(expandedEnv(test.env ?? {}, path.dirname(loaded.file)))
    if (Result.isFailure(env)) return yield* failedCase(test.name, started, env.failure)
    const opened = yield* open(env.success, envPrefixesOf(test))
    if (Result.isFailure(opened)) return yield* failedCase(test.name, started, opened.failure)
    const { client, session, generated } = opened.success
    const document = yield* client.GetDocument({ session })
    const misconfigured = document.blocks.flatMap((block) =>
      block._tag === "Misconfigured" ? [block] : [],
    )
    if (misconfigured.length > 0) {
      const errors = (shared.errors ??= documentErrors(misconfigured, loaded.file))
      const { named, missing } = namedForErrors(document, test.steps ?? [])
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
    const entered = new Map<BlockId, Answers>()
    for (const [id, given] of answers.success) {
      const { answers: taken, set } = yield* enterAnswers(client, session, id, given)
      const { as, values } = taken
      entered.set(id, taken)
      const refused = Object.entries(set.rejected)
      if (refused.length > 0)
        return yield* failedCase(
          test.name,
          started,
          refused.map(([field, why]) => `inputs ${as}.${shortened(field)}: ${why}`).join("\n"),
        )
      const invalid = Object.keys(values).flatMap((field) =>
        Object.hasOwn(set.errors, field)
          ? [`The test's input ${as}.${shortened(field)} is invalid: ${set.errors[field]}`]
          : [],
      )
      if (invalid.length > 0) invalidInputs.set(id, invalid)
    }
    if (options.verbose && entered.size > 0)
      for (const line of yield* inputLines(client, session, loaded.label, test.name, entered))
        yield* options.log(line)

    const s: Session = {
      client,
      session,
      document,
      configErrors,
      generated,
      timeout:
        loaded.testFile.settings?.timeout === undefined
          ? DEFAULT_TIMEOUT_MILLIS
          : millisOfDuration(loaded.testFile.settings.timeout),
      stop: options.stop,
      invalidInputs,
      named: new Set(
        Object.keys(test.inputs ?? {}).map((key) => toBlockId(key.slice(0, key.indexOf(".")))),
      ),
    }

    const implicit = test.steps === undefined || test.steps === null || test.steps.length === 0
    const steps = implicit ? everyBlock(document) : test.steps
    const reports: StepReport[] = []
    let failure: string | undefined
    for (const step of steps) {
      if (yield* Deferred.isDone(options.stop)) {
        failure = `Stopped by ${STOPPED_BY}.`
        break
      }
      const report = yield* runStep(
        s,
        step,
        targetNamed(loaded.targets, step.block),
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
      Effect.catchCause((cause) =>
        failedCase(test.name, started, `runbooks test could not run it: ${Cause.pretty(cause)}`),
      ),
    ),
  )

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
          message: `Not run: stopped by ${STOPPED_BY}.`,
          steps: [],
          assertions: [],
        })
        continue
      }
      reports.push(yield* runCase(options, loaded, test, openInProcess(options, loaded), shared))
    }
    return reports
  })
