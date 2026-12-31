import { roleKey } from "@runbooks/blocks-core/contract"
import { Array as Arr, type Duration, Effect, Exit, Function, Option, Result, Schema } from "effect"
import { CredentialAction, targetText } from "../../credential/lifecycle.ts"
import type { Identity } from "../../credential/provider.ts"
import type { ShownState } from "../../credential/shownState.ts"
import { shownQuestion } from "../blockWords.ts"
import type { Credentials } from "../credentials.ts"
import { repositoryPathOf } from "../nodeReads.ts"
import {
  type Approval,
  ApprovalId,
  type ApprovalTarget,
  Forbidden,
  type Origin,
  type QuestionView,
  type RunResult,
} from "../protocol.ts"
import type {
  Asking,
  Pending,
  PersonRequest,
  RunAsked,
  Runnable,
  Runner,
  Slot,
  StopAsked,
} from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import { repositoryFolderOf } from "../sessionRuns/task.ts"
import type { Asked } from "./asked.ts"
import { choicesBy, choicesOf, choiceView, type Met, sameQuestion, type Taken } from "./question.ts"
import type { OpenRequests } from "./requests.ts"

const QUESTION_TIMEOUT: Duration.Input = "2 seconds"

export const OPENED_BY_AGENT = {
  _tag: "Refused",
  reason: {
    _tag: "OpenedByAgent",
    message:
      "The window doesn't show a session that an agent opened, so the person can't approve this. Close this session, ask them to open the runbook in the window, and work in the session they opened: it goes on from what this one holds.",
  },
} as const

const sameAsked = (held: Pending["asked"], asked: Pending["asked"]): boolean => {
  switch (held._tag) {
    case "run":
      return asked._tag === "run" && asked.answer?.choice === held.answer?.choice
    case "act":
      return asked._tag === "act" && sameAction(held.action, asked.action)
    case "stop":
      return asked._tag === "stop" && asked.action === held.action
  }
}

const decodeApprovalId = Schema.decodeSync(ApprovalId)
const sameAction = Schema.toEquivalence(CredentialAction)

function pickedTarget(
  targets: Readonly<Record<string, string>>,
  state: ShownState | undefined,
): { readonly target: ApprovalTarget } | Record<string, never> {
  const choices =
    state?._tag === "SignedOut" || state?._tag === "Switching" ? (state.choices ?? []) : []
  const [level, id] = Object.entries(targets)[0] ?? []
  if (level === undefined || id === undefined) return {}
  const choice = choices.find((each) => each.level.name === level)
  const name = choice?.options.find((option) => option.id === id)?.name
  return {
    target: {
      level: targetText(level),
      id: targetText(id),
      ...(name === undefined || name === id ? {} : { name: targetText(name) }),
    },
  }
}

function foundTarget({ principal, targets }: Identity): { readonly target: ApprovalTarget } {
  const lines = Object.values(targets).flatMap((target) => {
    if (target === null) return []
    return [target.name === target.id ? target.id : `${target.name} (${target.id})`]
  })
  return { target: { name: targetText(lines.join(", ") || principal) } }
}

function targetOf(
  action: CredentialAction,
  state: ShownState | undefined,
): { readonly target: ApprovalTarget } | Record<string, never> {
  switch (action._tag) {
    case "SignInTo": {
      if (!("role" in action)) {
        const named =
          state?._tag === "ChoosingTarget" &&
          state.level.name === action.level &&
          state.needsSignIn?.id === action.id
            ? state.needsSignIn.name
            : undefined
        return {
          target: {
            level: targetText(action.level),
            id: targetText(action.id),
            ...(named === undefined ? {} : { name: targetText(named) }),
          },
        }
      }
      const row =
        state?._tag === "Ready"
          ? (state.reach ?? []).find(({ role }) => roleKey(role) === roleKey(action.role))
          : undefined
      return {
        target: {
          role: targetText(row?.role ?? action.role),
          ...(row?.id === undefined ? {} : { id: targetText(row.id) }),
          ...(row?.name === undefined ? {} : { name: targetText(row.name) }),
        },
      }
    }
    case "ChooseTarget": {
      const named =
        state?._tag === "ChoosingTarget" && action.id !== null
          ? state.options.find((option) => option.id === action.id)?.name
          : undefined
      return {
        target: {
          level: targetText(action.level),
          id: action.id === null ? null : targetText(action.id),
          ...(named === undefined ? {} : { name: targetText(named) }),
        },
      }
    }
    case "ChangeTarget":
    case "Switch":
      return { target: { level: targetText(action.level) } }
    case "SignIn":
      return pickedTarget(action.targets ?? {}, state)
    case "Confirm":
      return state?._tag === "Found" ? foundTarget(state.identity) : {}
    case "Decline":
    case "Cancel":
    case "CheckAgain":
    case "SignOut":
      return {}
    default: {
      const unhandled: never = action
      return unhandled
    }
  }
}

export const cardTarget = (
  { shown, shownAction }: Pick<Credentials, "shown" | "shownAction">,
  { slot, asked }: Pick<Pending, "slot" | "asked">,
): { readonly target?: ApprovalTarget } =>
  asked._tag === "act"
    ? targetOf(shownAction(slot.index, asked.action), shown(slot.index, asked.state))
    : {}

interface AsksHost
  extends
    Pick<RequestsHost, "options" | "records" | "recordAt" | "credentials" | "update">,
    Pick<RequestsHost, "hiddenAt" | "runReadsOf" | "repositoryFor" | "earlierChangesOf">,
    Pick<OpenRequests, "requestOf" | "askingOf" | "endAsking" | "endApproval">,
    Pick<Asked, "stopAsked"> {}

type AwaitsApproval =
  | { readonly _tag: "AwaitingApproval"; readonly approval: ApprovalId }
  | typeof OPENED_BY_AGENT

export interface Asks {
  readonly takenBy: (asking: Asking | undefined) => Taken | undefined
  readonly personAsked: (slot: Slot, subject?: string) => boolean
  readonly askToStop: (
    slot: Slot,
    action: StopAsked["action"],
  ) => Effect.Effect<
    AwaitsApproval | { readonly _tag: "Refused"; readonly reason: { readonly _tag: "Hidden" } }
  >
  readonly withdrawAsking: (slot: Slot) => Effect.Effect<boolean>
  readonly withdrawAsked: (slot: Slot, subject: string, asPerson: boolean) => Effect.Effect<boolean>
  readonly questionMet: (
    slot: Slot,
    runnable: Runnable,
    runner: Runner,
  ) => Effect.Effect<Option.Option<Met> | "unchecked">
  readonly askQuestion: (
    slot: Slot,
    met: Met,
    origin: Origin,
    asked: RunAsked,
  ) => Effect.Effect<RunResult>
  readonly ask: (
    slot: Slot,
    action: Approval["action"],
    asked: Pending["asked"],
  ) => Effect.Effect<AwaitsApproval>
  readonly asksApproval: (origin: Origin, command: string) => Effect.Effect<boolean, Forbidden>
}

export const makeAsks = (host: AsksHost): Asks => {
  const { options, records, recordAt, credentials, update } = host
  const { hiddenAt, runReadsOf, repositoryFor, earlierChangesOf } = host
  const { requestOf, askingOf, endAsking, endApproval, stopAsked } = host
  const { roots } = options

  let nextRequestOrder = 0
  const takenBy = (asking: Asking | undefined): Taken | undefined =>
    asking === undefined
      ? undefined
      : {
          subject: asking.question.subject,
          choices: asking.question.choices.map(({ key }) => key),
        }

  const personAsked = (slot: Slot, subject?: string): boolean => {
    const asking = askingOf(slot.id)
    return (
      asking?.metByPerson === true && (subject === undefined || asking.question.subject === subject)
    )
  }

  const askToStop = (slot: Slot, action: StopAsked["action"]) =>
    options.opener === "person" && hiddenAt(slot.index)
      ? Effect.succeed({ _tag: "Refused", reason: { _tag: "Hidden" } } as const)
      : ask(slot, action, stopAsked(slot, action))

  const withdrawAsking = (slot: Slot): Effect.Effect<boolean> =>
    update((emit) => {
      const held = askingOf(slot.id)
      if (held !== undefined) emit(endAsking(held))
      return held !== undefined
    })

  const withdrawAsked = (slot: Slot, subject: string, asPerson: boolean): Effect.Effect<boolean> =>
    update((emit) => {
      const held = askingOf(slot.id)
      if (held?.question.subject === subject) {
        emit(endAsking(held))
        return true
      }
      const request = requestOf(slot.id)
      if (!asPerson || request?._tag !== "Approval") return false
      if (request.pending.replaced?.asking.question.subject !== subject) return false
      const pending = { ...request.pending, replaced: undefined }
      recordAt(slot.index).request = { ...request, pending }
      return true
    })

  const questionMet = (slot: Slot, runnable: Runnable, runner: Runner) =>
    Effect.gen(function* () {
      const { block, props } = runnable.node
      const choices = block.question?.choices
      if (choices === undefined) return Option.none<Met>()
      const { reads, refused } = runReadsOf(slot, runnable)
      if (Result.isSuccess(refused) && refused.success !== undefined) return Option.none<Met>()
      const { values } = reads
      const repository = repositoryFor(slot)
      const repositoryPath = repositoryPathOf(block)
      const resolved = yield* Effect.option(
        runner.resolve({ roots, repository }, block.paths?.(props, values) ?? {}, repositoryPath),
      )
      if (Option.isNone(resolved)) return Option.none<Met>()
      const paths = resolved.value
      const folder = repositoryFolderOf(paths, repositoryPath, repository)
      const earlierChanges = folder === undefined ? undefined : earlierChangesOf(folder)
      const asked = yield* Effect.exit(
        runner.ask(block, props, {
          values,
          paths,
          roots,
          repository,
          ...(earlierChanges === undefined ? {} : { earlierChanges }),
        }),
      )
      if (Exit.isFailure(asked)) return "unchecked" as const
      if (Option.isNone(asked.value)) return Option.none<Met>()
      const offered = yield* choicesOf(asked.value.value, choices)
      return Option.some<Met>({ question: shownQuestion(asked.value.value), choices: offered })
    }).pipe(
      Effect.timeoutOption(QUESTION_TIMEOUT),
      Effect.map(Option.getOrElse(() => "unchecked" as const)),
    )

  const askQuestion = (slot: Slot, { question, choices }: Met, origin: Origin, asked: RunAsked) =>
    update((emit): RunResult => {
      const blockRecord = recordAt(slot.index)
      const request = blockRecord.request
      let held: Extract<PersonRequest, { readonly _tag: "Asking" }> | undefined
      switch (request?._tag) {
        case "Approval":
          emit(endApproval(request.pending))
          held = request.pending.replaced
          break
        case "Asking":
          held = request
          break
        case undefined:
          break
        default:
          Function.absurd(request)
      }
      const shown: QuestionView = {
        subject: question.subject,
        ...(question.subjectLabel === undefined ? {} : { subjectLabel: question.subjectLabel }),
        heading: question.heading,
        message: question.message,
        choices: Arr.map(choices, choiceView),
        origin,
      }
      blockRecord.request = {
        _tag: "Asking",
        order: held?.order ?? nextRequestOrder++,
        asking: {
          question: shown,
          metByPerson: origin === "person" || held?.asking.metByPerson === true,
          slot,
          asked,
        },
      }
      // A request that took the question's place told clients it was gone.
      if (request?._tag !== "Asking" || !sameQuestion(request.asking.question, shown))
        emit({ _tag: "QuestionChanged", block: slot.id, question: shown })
      return { _tag: "Asked", subject: question.subject }
    })

  const ask = (slot: Slot, action: Approval["action"], asked: Pending["asked"]) => {
    if (options.opener === "agent") return Effect.succeed(OPENED_BY_AGENT)
    return Effect.map(
      update((emit) => {
        const blockRecord = recordAt(slot.index)
        const request = blockRecord.request
        let replaced: Pending["replaced"]
        switch (request?._tag) {
          case "Approval": {
            const held = request.pending
            if (sameAsked(held.asked, asked)) return held.approval.approval
            replaced = held.replaced
            emit(endApproval(held))
            break
          }
          case "Asking":
            if (request.asking.metByPerson) replaced = request
            emit(endAsking(request.asking))
            break
          case undefined:
            break
          default:
            Function.absurd(request)
        }
        const nextRunVersion =
          asked._tag === "run" ? records.get(slot.index)?.nextRun?.version : undefined
        const nextFilesVersion = asked._tag === "run" ? asked.nextFilesVersion : undefined
        const choice =
          asked._tag === "run" && asked.answer !== undefined
            ? choicesBy(asked.runnable).find(({ key }) => key === asked.answer?.choice)
            : undefined
        const approval: Approval = {
          approval: decodeApprovalId(crypto.randomUUID()),
          block: slot.id,
          action,
          ...(nextRunVersion === undefined ? {} : { nextRunVersion }),
          ...(choice?.does === undefined
            ? {}
            : { answer: { choice: choice.key, does: choice.does } }),
          ...cardTarget(credentials, { slot, asked }),
          ...(nextFilesVersion === undefined ? {} : { nextFilesVersion }),
        }
        blockRecord.request = {
          _tag: "Approval",
          order: nextRequestOrder++,
          pending: { approval, slot, replaced, asked },
        }
        emit({ _tag: "ApprovalRequested", approval })
        return approval.approval
      }),
      (approval) => ({ _tag: "AwaitingApproval", approval }) as const,
    )
  }

  const asksApproval = (origin: Origin, command: string): Effect.Effect<boolean, Forbidden> => {
    switch (origin) {
      case "person":
        return Effect.succeed(false)
      case "agent":
        return Effect.flatMap(options.agents, (agents) =>
          agents.access
            ? Effect.succeed(agents.confirm)
            : Effect.fail(new Forbidden({ command, origin, reason: "agentAccessOff" })),
        )
    }
  }

  return {
    takenBy,
    personAsked,
    askToStop,
    withdrawAsking,
    withdrawAsked,
    questionMet,
    askQuestion,
    ask,
    asksApproval,
  }
}
