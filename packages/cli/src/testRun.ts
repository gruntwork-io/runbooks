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
import { said as shortened } from "@runbooks/core/domain/boilerplate/said"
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
  isFuzzInput,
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
  | "ReadEvents"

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
  envPrefixes: ReadonlyMap<BlockId, string>,
) => Effect.Effect<Result.Result<CaseSession, string>, E, R | Scope.Scope>

export interface Loaded {
  readonly file: string
  readonly label: string
  readonly document: RunbookDocument
  readonly targets: ReadonlyMap<BlockId, Target>
  readonly testFile: TestFile
}

const DEFAULT_TIMEOUT_MILLIS = 5 * 60 * 1000
const CANCEL_WAIT_MILLIS = 10_000
const CREDENTIAL_WAIT_MILLIS = 30_000
const REPORTED_LOG_LINES = 200
const MAX_ASSERTED_FILE_BYTES = 1024 * 1024

const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const

/** settings.timeout in milliseconds, in the 500ms, 30s, 5m, 1h form that testFile.ts's Duration checks. */
function timeoutMillis(timeout: string | undefined): number {
  const match = timeout === undefined ? null : /^(\d+)(ms|s|m|h)$/u.exec(timeout)
  if (match === null) return DEFAULT_TIMEOUT_MILLIS
  return Number(match[1]) * UNITS[match[2] as keyof typeof UNITS]
}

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
  readonly values: Record<string, FieldValue>
}

const answersOf = (fuzzSeed: string, loaded: Loaded, test: TestCase) =>
  Effect.gen(function* () {
    const answers = new Map<BlockId, Answers>()
    for (const [key, input] of Object.entries(test.inputs ?? {})) {
      if (input === null) continue
      const value = isFuzzInput(input)
        ? yield* fuzzValue(input.fuzz).pipe(
            Random.withSeed(JSON.stringify([fuzzSeed, loaded.label, test.name, key])),
            Effect.mapError(({ message }) => `inputs ${key}: ${message}`),
          )
        : input
      const dot = key.indexOf(".")
      const as = key.slice(0, dot)
      const block = decodeBlockId(as)
      if (Option.isNone(block))
        return yield* Effect.fail(`inputs ${key}: The runbook has no block with the id "${as}".`)
      const answered = answers.get(block.value) ?? { as, values: {} }
      answers.set(block.value, {
        ...answered,
        values: { ...answered.values, [key.slice(dot + 1)]: value },
      })
    }
    return answers
  })

interface Ended {
  readonly actual: StepActual
  readonly message?: string | undefined
  readonly exitCode?: number
  readonly view?: BlockView
}

const namesOf = (fields: ReadonlyArray<string>): string => fields.map(shortened).join(", ")

function waitingFor(blocker: Blocker): string {
  switch (blocker._tag) {
    case "Untrusted":
      return "trust"
    case "WaitingFor":
      return blocker.block
    case "EmptyInput":
      return `a value for ${shortened(blocker.input)} in ${blocker.block}`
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

function endedAs(view: BlockView, errors: ReadonlyArray<string>): Ended {
  if (view.class === "display")
    return errors.length > 0
      ? { actual: "config_error", message: errors[0], view }
      : { actual: "success", view }
  return endedWith(view.status, view, errors)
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
  return view.actions.includes("run") ? { actual: "ready", view } : endedAs(view, errors)
}

type InvalidInputs = ReadonlyMap<BlockId, ReadonlyArray<string>>

function withInvalidInputs(ended: Ended, block: BlockId, invalid: InvalidInputs): Ended {
  const { view } = ended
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
  readonly why: "timedOut" | "stopped" | "closed" | undefined
}

const credentialOf = (view: BlockView) =>
  view.class === "credential" ? view.credential : undefined

const logOfView = (view: BlockView): LogPage | undefined =>
  view.class === "task" ? view.log : undefined

const startingOver = (view: BlockView): boolean =>
  view.class === "credential" && view.credential === undefined && view.status._tag === "Idle"

const movesCredential = (event: EngineEvent, block: BlockId): boolean =>
  (event._tag === "CredentialChanged" || event._tag === "BlockStatusChanged") &&
  event.block === block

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
        if (events.length === 0 && (yield* millisSince(asked)) < waits) return "closed" as const
        from = page.next ?? from
      }
    })
    return yield* Effect.raceFirst(read, Deferred.await(s.stop).pipe(Effect.as("stopped" as const)))
  })

const settleCredential = (s: Session, block: BlockId, millis: number) =>
  Effect.gen(function* () {
    const started = yield* Clock.monotonicTimeNanos
    const left = Effect.map(millisSince(started), (since) => Math.max(1, millis - since))
    const now = s.client.GetBlock({ session: s.session, block })
    for (;;) {
      const outcome = yield* waitFor(s, block, yield* left)
      if (typeof outcome === "string") return { view: yield* now, why: outcome } satisfies Settled
      if (!startingOver(outcome)) return { view: outcome, why: undefined } satisfies Settled
      const move = yield* nextMove(s, block, outcome.sequence, yield* left)
      if (move === "closed") return { view: outcome, why: move } satisfies Settled
      if (move !== "moved") return { view: yield* now, why: move } satisfies Settled
      if ((yield* millisSince(started)) >= millis)
        return { view: yield* now, why: "timedOut" } satisfies Settled
    }
  })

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

function credentialFailure(error: CredentialFailure): string {
  return markedInvisible(`${error.kind}: ${error.message}`)
}

const shown = (words: string): string => markedInvisible(providerWords(words))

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

function noLogin(view: BlockView): Ended {
  const state = credentialOf(view)
  const why =
    state?._tag === "SignedOut" && state.lastError !== undefined
      ? ` ${credentialFailure(state.lastError)}`
      : ""
  return { actual: "skip", message: `No login was found to sign in with.${why}`, view }
}

const runBlock = (
  s: Session,
  step: Step,
  target: Target | undefined,
  node: BlockNode | undefined,
): Effect.Effect<Ended, Undelivered> =>
  Effect.gen(function* () {
    const expect = step.expect ?? DEFAULT_EXPECT
    const block = toBlockId(step.block)
    const errors = (node === undefined ? undefined : s.configErrors.get(node.index)) ?? []
    if (node?.class === "credential") {
      const looked = yield* settleCredential(s, block, CREDENTIAL_WAIT_MILLIS)
      const state = credentialOf(looked.view)?._tag
      if (state === "Found") {
        yield* s.client.ActOnCredential({ session: s.session, block, action: { _tag: "Confirm" } })
        const checked = yield* settleCredential(s, block, CREDENTIAL_WAIT_MILLIS)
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
    if (target?.kind === "display" || node?.class === "display")
      return endedAs(yield* s.client.GetBlock({ session: s.session, block }), errors)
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
        const question = view.class === "task" ? view.question : undefined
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
            return { actual: "fail", message: `Needs input: ${namesOf(reason.fields)}`, view }
          case "NeedsReview":
            return {
              actual: "fail",
              message: `Needs review: ${namesOf(reason.unreviewed)}`,
              view,
            }
          case "AlreadyRunning":
            return { actual: "fail", message: "The block is already running.", view }
          case "AlreadyDone":
            return endedAs(view, errors)
          case "Hidden":
            return { actual: "hidden", message: "The block is hidden.", view }
          case "NextRunChanged":
            return { actual: "fail", message: "The block's next run changed.", view }
          case "NextFilesChanged":
            return { actual: "fail", message: "The block's next files changed.", view }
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

const showing = (s: Session, node: BlockNode, block: BlockId, expect: ExpectedStatus) =>
  Effect.gen(function* () {
    const view = yield* s.client.GetBlock({ session: s.session, block, logLimit: 0 })
    if (view.hidden !== true && expect !== "hidden") return undefined
    const around = (enclosingConditions(s.document).get(node.index) ?? []).flatMap((index) => {
      const outer = s.document.blocks[index]
      return outer?.showWhen === undefined || outer._tag === "Misconfigured"
        ? []
        : [{ outer, condition: outer.showWhen }]
    })
    const own = node._tag === "Misconfigured" ? undefined : node.showWhen
    const outputs = yield* s.client.GetOutputs({ session: s.session })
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
      const fields = view.class === "form" || view.class === "task" ? (view.fields ?? []) : []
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
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => `${prefix}   ${markedOneLine(key)} = ${value}`),
    ]
  })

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

const OUTPUT_REFERENCE = /^outputs\.([^.]+)\.(.+)$/u

const nodeNamed = (document: RunbookDocument, written: string): BlockNode | undefined => {
  const id = decodeBlockId(written)
  return Option.isNone(id) ? undefined : document.blocks.find((b) => b.id === id.value)
}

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
        outputs:
          ended.view === undefined || ended.view.class === "display" ? {} : ended.view.outputs,
        ...(log === undefined ? {} : { log }),
        assertions: [],
      }))
    if (node === undefined)
      return yield* report(
        { actual: "missing" },
        false,
        `The runbook has no block with the id "${step.block}".`,
      )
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
          `Left as it is: the test's inputs don't name it, and it needs ${namesOf(view.status.fields)}. A block that reads it waits for it.`,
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
        return id !== undefined && key !== undefined && outputs[id]?.[key] !== undefined
      })
      if (present.length > 0) {
        passed = false
        message = `Expected these outputs to be missing, but they are set: ${present.join(", ")}`
      }
    }
    const ran = ended.actual !== "skip" && ended.actual !== "missing"
    const hasLog = ended.view === undefined || ended.view.class === "task"
    const log =
      ran && hasLog && (verbose || !passed) ? yield* logOf(s, toBlockId(step.block)) : undefined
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

function envPrefixesOf(test: TestCase): ReadonlyMap<BlockId, string> {
  return new Map(
    (test.steps ?? []).flatMap((step) => {
      const block = Option.getOrUndefined(decodeBlockId(step.block))
      return step.env_prefix === undefined || block === undefined
        ? []
        : [[block, step.env_prefix] as const]
    }),
  )
}

function everyBlock(loaded: Loaded): ReadonlyArray<Step> {
  return loaded.document.blocks.flatMap((node) => {
    if (node.idAsWritten === undefined || node.id === undefined) return []
    const target = loaded.targets.get(node.id)
    return [
      { block: node.idAsWritten, expect: target?.kind === "external" ? "skip" : DEFAULT_EXPECT },
    ]
  })
}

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
  envPrefixes: ReadonlyMap<BlockId, string>,
) =>
  serveEngine({
    registry: options.registry,
    appVersion: options.appVersion,
    workingFolders: path.join(folder, "working"),
    stateFolders: path.join(folder, "state"),
    processEnvironment: environment,
    secrets: secretValues(environment).map((value) => Redacted.make(value)),
    blockTimeLimits: "ignore",
    formValues: "live",
    envPrefixes,
    servicePrincipalTenants: "ignore",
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

/** One gap's lines take at most MAX_RUN_LOG_LINES / LIMITS.maxLogLimit reads: two. */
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
          const page = logOfView(read.success)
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
  ReadEvents: (payload) => client.ReadEvents(payload),
})

const openInProcess =
  <R extends Registry>(options: RunOptions<R>, loaded: Loaded) =>
  (env: Readonly<Record<string, string>>, envPrefixes: ReadonlyMap<BlockId, string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const folder = yield* Effect.acquireRelease(fs.mkdtemp("runbooks-test-"), (dir) =>
        Effect.ignore(fs.rm(dir, { recursive: true, force: true })),
      )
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
    const misconfigured = (yield* client.GetDocument({ session })).blocks.flatMap((block) =>
      block._tag === "Misconfigured" ? [block] : [],
    )
    if (misconfigured.length > 0) {
      const errors = (shared.errors ??= documentErrors(misconfigured, loaded.file))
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
    for (const [id, { as, values }] of answers.success) {
      const set = yield* client.SetValues({ session, block: id, values })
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
