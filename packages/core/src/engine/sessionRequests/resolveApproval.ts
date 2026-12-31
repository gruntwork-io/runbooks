import { Effect, Exit, Scope } from "effect"
import { bugInRunbooks } from "../../errors/bug.ts"
import { type Refusal, UnknownApproval } from "../protocol.ts"
import type { Session, StopAsked } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import { awaitEnd } from "../sessionRuns/start.ts"
import type { Asked } from "./asked.ts"
import type { Asks } from "./asks.ts"
import type { RequestChanges } from "./changes.ts"
import type { NewWaits } from "./newWaits.ts"
import { questionHolds, questionVerdict } from "./question.ts"
import type { Refusals } from "./refusals.ts"
import type { OpenRequests } from "./requests.ts"
import type { Waits } from "./waits.ts"

interface ApprovalCommandsHost
  extends
    Pick<RequestsHost, "options" | "lock" | "diskReads" | "notClosing" | "takenNow">,
    Pick<RequestsHost, "credentials" | "trustedRunner" | "update">,
    Pick<RequestsHost, "nextFilesFor" | "takeKept" | "acceptsOf">,
    Pick<RequestsHost, "runReadsOf" | "start" | "stop" | "reset">,
    Pick<OpenRequests, "approvalsAsked" | "approvalOf" | "settle">,
    Pick<Waits, "stoppedRun" | "lostRefusal" | "stopWaiting" | "release">,
    NewWaits,
    Pick<Asked, "copyFor">,
    Pick<Asks, "questionMet">,
    Pick<Refusals, "runRefusal" | "startRefusal">,
    Pick<RequestChanges, "withdrawApproval" | "denyAll"> {}

export type ApprovalCommands = Pick<Session, "resolveApproval" | "denyApprovals">

export const makeApprovalCommands = (host: ApprovalCommandsHost): ApprovalCommands => {
  const { options, lock, diskReads, notClosing, takenNow } = host
  const { credentials, trustedRunner, update, nextFilesFor, takeKept, acceptsOf } = host
  const { runReadsOf, start, stop, reset, approvalsAsked, approvalOf, settle } = host
  const { stoppedRun, lostRefusal, stopWaiting, release, waitingRun, beginWait } = host
  const { copyFor, questionMet, runRefusal, startRefusal, withdrawApproval, denyAll } = host

  const resolveApproval: Session["resolveApproval"] = (approval, approve, follows) =>
    Effect.gen(function* () {
      const entered = yield* lock.withPermit(
        Effect.gen(function* () {
          yield* takenNow({ _tag: "ResolveApproval", approve })
          const held = approve
            ? approvalsAsked().find((candidate) => candidate.approval.approval === approval)
            : undefined
          if (held?.asked._tag !== "run") return undefined
          const wait = yield* waitingRun(held.slot, "agent", true, { follows }, approval)
          return { run: held.asked, wait, waiting: yield* beginWait(wait) }
        }),
      )
      if (entered?.waiting !== undefined) yield* entered.waiting
      const run = entered?.run
      const answer = lock.withPermit(
        Effect.gen(function* () {
          yield* notClosing
          if (entered?.wait.checking !== undefined) {
            const ended = yield* stoppedRun(entered.wait)
            if (ended?.reason._tag === "Stopped")
              return Effect.succeed({ ...ended, reason: ended.reason })
          }
          yield* takenNow({ _tag: "ResolveApproval", approve })
          const held = approvalsAsked().find(
            (candidate) => candidate.approval.approval === approval,
          )
          if (held === undefined) return yield* new UnknownApproval({ approval })
          const { slot, asked } = held
          const files =
            approve && asked._tag === "run" && asked.nextFilesVersion !== undefined
              ? yield* nextFilesFor(slot, "person", asked.nextFilesVersion)
              : undefined
          const runner = trustedRunner()
          const questionStale =
            approve && asked._tag === "run" && runner !== undefined
              ? !questionHolds(
                  asked,
                  questionVerdict(
                    yield* questionMet(slot, asked.runnable, runner),
                    asked.answer,
                    asked.answer === undefined || "ahead" in asked.answer
                      ? undefined
                      : { subject: asked.answer.subject, choices: [asked.answer.choice] },
                  ),
                )
              : false
          const policy = yield* options.editedFiles
          // Answered and started in one go: an approval cancelled between would start nothing.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              let stops: StopAsked | undefined
              const settled = yield* update((emit) => {
                if (approvalOf(slot.id) !== held) return undefined
                if (!approve || (asked._tag === "run" && asked.copy !== copyFor(slot))) {
                  withdrawApproval(held).forEach(emit)
                  return undefined
                }
                if (asked._tag === "run") {
                  const reason: Refusal | undefined =
                    (entered === undefined ? undefined : lostRefusal(entered.wait)) ??
                    runRefusal(
                      slot,
                      "person",
                      held.approval.action === "run" ? held.approval.nextRunVersion : undefined,
                      entered?.wait,
                    ) ??
                    startRefusal(slot, asked.runnable, entered?.wait.asked) ??
                    (files?._tag === "Changed"
                      ? { _tag: "NextFilesChanged" }
                      : questionStale
                        ? { _tag: "QuestionGone" }
                        : // Last: it takes the render, which only a run that starts may do.
                          files?._tag === "Same" && !takeKept(slot.index, files.kept)
                          ? { _tag: "NextFilesChanged" }
                          : undefined)
                  if (reason !== undefined) {
                    withdrawApproval(held).forEach(emit)
                    return { _tag: "Refused", reason } as const
                  }
                }
                if (entered !== undefined) entered.wait.approved = true
                settle(held)
                emit({ _tag: "ApprovalResolved", approval, approved: true })
                if (asked._tag === "stop") {
                  stops = asked
                  return undefined
                }
                if (asked._tag === "act") return asked
                // Read in this step: saving the answer waits, and a render can start meanwhile.
                const kept = files?._tag === "Same" ? files.kept : undefined
                return {
                  ...asked,
                  kept,
                  accepts: kept === undefined ? undefined : acceptsOf(slot.index, kept, policy),
                  read: runReadsOf(slot, asked.runnable),
                }
              }).pipe(Effect.exit)
              if (stops !== undefined) {
                const waited = yield* Effect.exit(stopWaiting(slot, stops.action))
                const ending = yield* stops.action === "cancel" ? stop(slot, "cancel") : reset(slot)
                return Effect.as(awaitEnd([settled, waited], ending), undefined)
              }
              const approved = yield* settled
              if (approved === undefined) return Effect.succeed(undefined)
              switch (approved._tag) {
                case "Refused":
                  return Effect.succeed(approved)
                case "run": {
                  const { kept } = approved
                  yield* start(
                    slot,
                    approved.runnable,
                    approved.answer?.choice,
                    approved.fails,
                    approved.accepts,
                    // Only an agent's run waits for approval (`asksApproval`): approved, it is still the agent's.
                    "agent",
                    approved.read,
                    entered?.wait,
                  ).pipe(
                    Effect.onExit((exit) =>
                      kept === undefined || Exit.isSuccess(exit)
                        ? Effect.void
                        : Scope.close(kept.scope, Exit.void),
                    ),
                  )
                  return Effect.succeed(undefined)
                }
                case "act": {
                  const acting = trustedRunner()
                  if (acting === undefined)
                    return yield* bugInRunbooks("an approval held in an untrusted session")
                  yield* credentials.act(slot.index, approved.action, acting.openProvider, "agent")
                  return Effect.succeed(undefined)
                }
              }
            }),
          )
        }).pipe(Effect.ensuring(entered === undefined ? Effect.void : release(entered.wait))),
      )
      return yield* Effect.flatten(run?.copy === undefined ? answer : diskReads.withPermit(answer))
    }).pipe(Effect.scoped)

  const denyApprovals: Session["denyApprovals"] = lock.withPermit(update(denyAll))

  return { resolveApproval, denyApprovals }
}
