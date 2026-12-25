import { ifClass } from "@runbooks/blocks-core/contract"
import { Effect } from "effect"
import { CredentialAction, type CredentialState } from "../../credential/lifecycle.ts"
import { type Approval, NEVER_WAITING_CREDENTIAL_ACTIONS, WrongClass } from "../protocol.ts"
import type { Session } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import type { Asked } from "./asked.ts"
import { type Asks, OPENED_BY_AGENT } from "./asks.ts"
import type { RequestChanges } from "./changes.ts"
import type { Refusals } from "./refusals.ts"
import type { OpenRequests } from "./requests.ts"
import type { Waits } from "./waits.ts"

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

  const cancelBlock: Session["cancelBlock"] = (block, origin, subject) =>
    lock.withPermit(
      Effect.gen(function* () {
        yield* notClosing
        yield* takenNow({ _tag: "CancelBlock" })
        const asks = yield* asksApproval(origin, "CancelBlock")
        const slot = yield* taskSlot(block)
        if (asks && personAsked(slot, subject)) return QUESTION_OPEN
        if (subject !== undefined)
          return (yield* withdrawAsked(slot, subject, !asks)) ? "cancelled" : "notAsked"
        const waited = yield* stopWaiting(slot, "cancel", asks ? "agent" : undefined)
        const run = runAt(slot.index)
        if (
          asks &&
          ((run?.state._tag === "Running" && run.origin !== "agent") ||
            personsWait(slot.id) !== undefined)
        )
          return yield* askToStop(slot, "cancel")
        const withdrew = (yield* withdraw(slot, asks)) || (yield* withdrawAsking(slot))
        return (yield* stop(slot, "keep")) || withdrew || waited ? "cancelled" : "notRunning"
      }),
    )

  const resetBlock: Session["resetBlock"] = (block, origin) =>
    lock.withPermit(
      Effect.gen(function* () {
        yield* notClosing
        yield* takenNow({ _tag: "ResetBlock" })
        const asks = yield* asksApproval(origin, "ResetBlock")
        const slot = yield* formOrTaskSlot(block)
        if (asks && (personAsked(slot) || approvalOf(slot.id)?.replaced !== undefined))
          return QUESTION_OPEN
        yield* stopWaiting(slot, "reset", asks ? "agent" : undefined)
        if (asks && holdsPersons(slot)) return yield* askToStop(slot, "reset")
        yield* withdraw(slot, asks)
        yield* withdrawAsking(slot)
        yield* reset(slot)
        return "reset"
      }),
    )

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
