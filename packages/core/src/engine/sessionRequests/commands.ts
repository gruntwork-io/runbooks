import { ifClass } from "@runbooks/blocks-core/contract"
import { Effect, Exit } from "effect"
import { CredentialAction, type CredentialState } from "../../credential/lifecycle.ts"
import { type Approval, NEVER_WAITING_CREDENTIAL_ACTIONS, WrongClass } from "../protocol.ts"
import type { Session } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import { awaitEnd } from "../sessionRuns/start.ts"
import type { Asked } from "./asked.ts"
import { type Asks, OPENED_BY_AGENT } from "./asks.ts"
import type { RequestChanges } from "./changes.ts"
import type { Refusals } from "./refusals.ts"
import type { OpenRequests } from "./requests.ts"
import { endingOf, type Waits } from "./waits.ts"

const QUESTION_OPEN = { _tag: "Refused", reason: { _tag: "QuestionOpen" } } as const

const neverWaits = (
  tag: CredentialAction["_tag"],
): tag is (typeof NEVER_WAITING_CREDENTIAL_ACTIONS)[number] =>
  (NEVER_WAITING_CREDENTIAL_ACTIONS as ReadonlyArray<string>).includes(tag)

function approvedAction(
  action: CredentialAction,
  state: CredentialState | undefined,
): Approval["action"] | undefined {
  if (neverWaits(action._tag)) return undefined
  if (action._tag !== "ChooseTarget") return action._tag
  return state?._tag === "Ready" ||
    (state?._tag === "ChoosingTarget" && state.identity !== undefined)
    ? action._tag
    : undefined
}

interface CommandsHost
  extends
    Pick<RequestsHost, "options" | "lock" | "notClosing" | "takenNow">,
    Pick<RequestsHost, "byId" | "taskSlot" | "formOrTaskSlot" | "runbook" | "runAt">,
    Pick<RequestsHost, "credentials" | "trustedRunner" | "stop" | "reset">,
    Pick<OpenRequests, "approvalOf">,
    Pick<Waits, "personsWait" | "stopWaiting">,
    Pick<Asked, "holdsPersons">,
    Pick<Asks, "asksApproval" | "personAsked" | "ask" | "askToStop">,
    Pick<Asks, "withdrawAsked" | "withdrawAsking">,
    Pick<Refusals, "actRefusal">,
    Pick<RequestChanges, "withdraw"> {}

export type Commands = Pick<Session, "cancelBlock" | "resetBlock" | "actOnCredential">

export const makeCommands = (host: CommandsHost): Commands => {
  const { options, lock, notClosing, takenNow, byId, taskSlot, formOrTaskSlot } = host
  const { runbook, runAt, credentials, trustedRunner, stop, reset } = host
  const { approvalOf, personsWait, stopWaiting, holdsPersons } = host
  const { asksApproval, personAsked, ask, askToStop, withdrawAsked, withdrawAsking } = host
  const { actRefusal, withdraw } = host

  const cancelAfter = (
    awaited: Effect.Effect<void> | undefined,
    ...[block, origin, subject]: Parameters<Session["cancelBlock"]>
  ): ReturnType<Session["cancelBlock"]> =>
    Effect.gen(function* () {
      yield* notClosing
      yield* takenNow({ _tag: "CancelBlock" })
      const asks = yield* asksApproval(origin, "CancelBlock")
      const slot = yield* taskSlot(block)
      if (asks && personAsked(slot, subject)) return Effect.succeed(QUESTION_OPEN)
      if (subject !== undefined)
        return Effect.succeed(
          (yield* withdrawAsked(slot, subject, !asks))
            ? ("cancelled" as const)
            : ("notAsked" as const),
        )
      const waited = yield* Effect.exit(stopWaiting(slot, "cancel", asks ? "agent" : undefined))
      const run = runAt(slot.index)
      const alreadyEnding = endingOf(run)
      if (
        asks &&
        ((run?.state._tag === "Running" && run.origin !== "agent" && alreadyEnding === undefined) ||
          personsWait(slot.id) !== undefined)
      ) {
        yield* waited
        return alreadyEnding === undefined || alreadyEnding === awaited
          ? Effect.succeed(yield* askToStop(slot, "cancel"))
          : Effect.andThen(alreadyEnding, cancelAfter(alreadyEnding, block, origin, subject))
      }
      const hadApproval = approvalOf(slot.id) !== undefined
      const approval = yield* Effect.exit(withdraw(slot, asks))
      const asking = (Exit.isSuccess(approval) ? approval.value : hadApproval)
        ? Exit.succeed(false)
        : yield* Effect.exit(withdrawAsking(slot))
      const tried = [waited, approval, asking]
      const ending = yield* stop(slot, "cancel")
      const cancelled =
        awaited !== undefined ||
        ending !== undefined ||
        tried.some((exit) => Exit.isSuccess(exit) && exit.value)
      return Effect.as(
        awaitEnd(tried, ending),
        cancelled ? ("cancelled" as const) : ("notRunning" as const),
      )
    }).pipe(lock.withPermit, Effect.flatten)

  const resetAfter = (
    awaited: Effect.Effect<void> | undefined,
    ...[block, origin]: Parameters<Session["resetBlock"]>
  ): ReturnType<Session["resetBlock"]> =>
    Effect.gen(function* () {
      yield* notClosing
      yield* takenNow({ _tag: "ResetBlock" })
      const asks = yield* asksApproval(origin, "ResetBlock")
      const slot = yield* formOrTaskSlot(block)
      if (asks && (personAsked(slot) || approvalOf(slot.id)?.replaced !== undefined))
        return Effect.succeed(QUESTION_OPEN)
      const waited = yield* Effect.exit(stopWaiting(slot, "reset", asks ? "agent" : undefined))
      if (asks && holdsPersons(slot)) {
        yield* waited
        const ending = endingOf(runAt(slot.index))
        return ending === undefined || ending === awaited
          ? Effect.succeed(yield* askToStop(slot, "reset"))
          : Effect.andThen(ending, resetAfter(ending, block, origin))
      }
      const approval = yield* Effect.exit(withdraw(slot, asks))
      const asking = yield* Effect.exit(withdrawAsking(slot))
      const ending = yield* reset(slot)
      return Effect.as(awaitEnd([waited, approval, asking], ending), "reset" as const)
    }).pipe(lock.withPermit, Effect.flatten)

  const cancelBlock: Session["cancelBlock"] = (...asked) => cancelAfter(undefined, ...asked)
  const resetBlock: Session["resetBlock"] = (...asked) => resetAfter(undefined, ...asked)

  const actOnCredential: Session["actOnCredential"] = (block, action, origin) =>
    lock.withPermit(
      Effect.gen(function* () {
        yield* notClosing
        yield* takenNow({ _tag: "ActOnCredential" })
        const asks = yield* asksApproval(origin, "ActOnCredential")
        const slot = yield* byId(block)
        if (ifClass(slot.node, "credential") === undefined)
          return yield* new WrongClass({
            block,
            class: slot.node.class,
            expected: ["credential"],
          })
        if (!runbook().credentialSlotAt.has(slot.index))
          return { _tag: "NotAllowed", state: "Misconfigured" } as const
        const state = credentials.stateOf(slot.index)
        const approved = asks ? approvedAction(action, state) : undefined
        if (approved !== undefined && options.opener === "agent") return OPENED_BY_AGENT
        const runner = trustedRunner()
        if (runner === undefined) return { _tag: "NotAllowed", state: "Blocked" } as const
        const refused = actRefusal(slot, action, origin)
        if (refused !== undefined) return refused
        if (approved === undefined)
          return yield* credentials.act(slot.index, action, runner.openProvider, origin)
        return yield* ask(slot, approved, { _tag: "act", action, state })
      }),
    )

  return { cancelBlock, resetBlock, actOnCredential }
}
