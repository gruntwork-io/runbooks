import { Effect } from "effect"
import { type HeldRequest, sensitiveValuesOf } from "../../credential/heldRequest.ts"
import { MASK } from "../../domain/exec/outputValues.ts"
import { redactor } from "../../domain/vcs/redact.ts"
import type { Credentials } from "../credentials.ts"
import {
  type Approval,
  ApprovalId,
  type ApprovalTarget,
  type EngineEvent,
  type QuestionView,
} from "../protocol.ts"
import type { Pending, PersonRequest, Slot, WaitingRun } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import { type Asked, sameForm, sameFormEntered } from "./asked.ts"
import { movesReadyTarget } from "./refusals.ts"
import { approvalIn, askingIn, type OpenRequests } from "./requests.ts"
import type { Waits } from "./waits.ts"

const namesHidden = (target: ApprovalTarget, request: HeldRequest | undefined): boolean => {
  if (request === undefined) return false
  const hide = redactor(sensitiveValuesOf(request), { mark: MASK, valuesOnly: true })
  return Object.values(target).some((text) => text !== null && hide(text) !== text)
}

const makeHiddenSince = () => {
  const drawnWith = new WeakMap<Approval, HeldRequest | undefined>()
  return ({ approval, slot }: Pending, requestOf: Credentials["requestOf"]): boolean => {
    if (!("target" in approval) || approval.target === undefined) return false
    const now = requestOf(slot.index)
    const then = drawnWith.get(approval) ?? now
    drawnWith.set(approval, then)
    return namesHidden(approval.target, now) && !namesHidden(approval.target, then)
  }
}

interface RequestChangesHost
  extends
    Pick<RequestsHost, "records" | "recordAt" | "runAt" | "credentials" | "update">,
    Pick<RequestsHost, "hiddenAt" | "usersRunning" | "keptVersion">,
    Pick<OpenRequests, "requestsAsked" | "approvalsAsked" | "askingsAsked" | "approvalOf">,
    Pick<OpenRequests, "endAsking" | "endApproval">,
    Pick<Waits, "isLive" | "isStopped">,
    Pick<Asked, "copyFor" | "stopAsked" | "holdsPersons" | "runHolds"> {
  readonly waitingRuns: ReadonlySet<WaitingRun>
}

export interface RequestChanges {
  readonly withdrawAtReload: () => void
  readonly askingChanges: () => ReadonlyArray<EngineEvent>
  readonly withdrawApproval: (held: Pending) => ReadonlyArray<EngineEvent>
  readonly approvalChanges: (requestOf: Credentials["requestOf"]) => ReadonlyArray<EngineEvent>
  readonly renewedApprovals: () => ReadonlyArray<EngineEvent>
  readonly withdraw: (slot: Slot, keepsQuestion: boolean) => Effect.Effect<boolean>
  readonly denyAll: (emit: (event: EngineEvent) => void) => void
}

export const makeRequestChanges = (host: RequestChangesHost): RequestChanges => {
  const { records, recordAt, runAt, credentials, update, hiddenAt, usersRunning } = host
  const { keptVersion, requestsAsked, approvalsAsked, askingsAsked, approvalOf } = host
  const { endAsking, endApproval, waitingRuns, isLive, isStopped } = host
  const { copyFor, stopAsked, holdsPersons, runHolds } = host

  let withdrawnByReload: ReadonlyArray<PersonRequest> = []
  const withdrawAtReload = () => {
    withdrawnByReload = requestsAsked()
  }

  const approvalWaits = (approval: ApprovalId): boolean =>
    Array.from(waitingRuns).some(
      (wait) => wait.approval === approval && !isStopped(wait) && !wait.second,
    )

  const holds = ({ approval, slot, asked }: Pending): boolean => {
    switch (asked._tag) {
      case "run":
        return approvalWaits(approval.approval)
          ? runAt(slot.index) === asked.run && copyFor(slot) === asked.copy
          : runHolds(slot, asked, sameForm)
      case "act":
        return (
          credentials.stateOf(slot.index) === asked.state &&
          (!movesReadyTarget(asked.action, asked.state) || usersRunning(slot).length === 0)
        )
      case "stop": {
        const { covers } = asked
        if (
          covers !== undefined &&
          !(waitingRuns.has(covers) && isLive(covers)) &&
          !(asked.action === "reset" && holdsPersons(slot))
        )
          return false
        const now = stopAsked(slot, asked.action)
        return (
          !hiddenAt(slot.index) &&
          now.run === asked.run &&
          now.state === asked.state &&
          now.submit === asked.submit &&
          now.markedDone === asked.markedDone
        )
      }
    }
  }

  const askingChanges = (): ReadonlyArray<EngineEvent> => {
    const dropped = withdrawnByReload.flatMap(askingIn)
    withdrawnByReload = withdrawnByReload.filter((request) => {
      switch (request._tag) {
        case "Approval":
          return true
        case "Asking":
          return false
      }
    })
    return [
      ...dropped.map(endAsking),
      ...askingsAsked().flatMap((held) =>
        runHolds(held.slot, held.asked, sameFormEntered) ? [] : [endAsking(held)],
      ),
    ]
  }

  /** Ends a request that ran nothing: the question it stood in for is the person's to answer. */
  const withdrawApproval = (held: Pending): ReadonlyArray<EngineEvent> => {
    const resolved = endApproval(held)
    const { replaced } = held
    if (
      replaced === undefined ||
      !runHolds(replaced.asking.slot, replaced.asking.asked, sameFormEntered)
    )
      return [resolved]
    const question: QuestionView = { ...replaced.asking.question, origin: "person" }
    recordAt(held.slot.index).request = { ...replaced, asking: { ...replaced.asking, question } }
    return [resolved, { _tag: "QuestionChanged", block: held.slot.id, question }]
  }

  const hiddenSince = makeHiddenSince()

  const approvalChanges = (requestOf: Credentials["requestOf"]): ReadonlyArray<EngineEvent> => {
    const dropped = withdrawnByReload.flatMap(approvalIn)
    withdrawnByReload = withdrawnByReload.filter((request) => {
      switch (request._tag) {
        case "Approval":
          return false
        case "Asking":
          return true
      }
    })
    return [
      ...dropped.map(endApproval),
      ...approvalsAsked().flatMap((held) =>
        holds(held) && !hiddenSince(held, requestOf) ? [] : withdrawApproval(held),
      ),
    ]
  }

  const renewedApprovals = (): ReadonlyArray<EngineEvent> =>
    approvalsAsked().flatMap((held) =>
      held.approval.action !== "run" ||
      approvalWaits(held.approval.approval) ||
      ((held.approval.nextRunVersion === undefined ||
        records.get(held.slot.index)?.nextRun?.version === held.approval.nextRunVersion) &&
        (held.approval.nextFilesVersion === undefined ||
          keptVersion(held.slot) === held.approval.nextFilesVersion))
        ? []
        : withdrawApproval(held),
    )

  const withdraw = (slot: Slot, keepsQuestion: boolean): Effect.Effect<boolean> =>
    update((emit) => {
      const held = approvalOf(slot.id)
      if (held !== undefined)
        (keepsQuestion ? withdrawApproval(held) : [endApproval(held)]).forEach(emit)
      return held !== undefined
    })

  const denyAll = (emit: (event: EngineEvent) => void) => {
    for (const held of approvalsAsked()) withdrawApproval(held).forEach(emit)
    for (const held of askingsAsked()) {
      if (!held.metByPerson) emit(endAsking(held))
      else if (held.question.origin === "agent") {
        const question: QuestionView = { ...held.question, origin: "person" }
        const blockRecord = recordAt(held.slot.index)
        if (blockRecord.request?._tag === "Asking")
          blockRecord.request = { ...blockRecord.request, asking: { ...held, question } }
        emit({ _tag: "QuestionChanged", block: held.slot.id, question })
      }
    }
  }

  return {
    withdrawAtReload,
    askingChanges,
    withdrawApproval,
    approvalChanges,
    renewedApprovals,
    withdraw,
    denyAll,
  }
}
