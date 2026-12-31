import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { Deferred, Effect, Option, Scope } from "effect"
import { ApprovalId, type Origin } from "../protocol.ts"
import type {
  BlockForm,
  PressedSubmit,
  RequestOrder,
  Slot,
  StopAsked,
  WaitingRun,
} from "../session.ts"
import { NONE_SUPPOSED } from "../sessionReads/pass.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import type { Presses } from "./presses.ts"
import { endingOf, type Waits } from "./waits.ts"

interface NewWaitsHost
  extends
    Pick<RequestsHost, "lock" | "runbook" | "runAt" | "documentsTaken" | "records">,
    Pick<RequestsHost, "readingAs" | "stillRendering" | "unsubmittedReadBy" | "notReady">,
    Pick<RequestsHost, "blockersOf" | "formsReadThrough" | "asRefused" | "rendersEnd">,
    Pick<Waits, "waitingRuns" | "isLive" | "isStopped" | "isSecondRun" | "lostRefusal">,
    Pick<Waits, "targetChecks" | "beginCheck" | "release">,
    Pick<Presses, "readsRendering" | "runPressOf" | "submitPressOf"> {}

export interface NewWaits {
  readonly waitingRun: (
    slot: Slot,
    origin: Origin,
    startsItself: boolean,
    order: RequestOrder,
    approval?: ApprovalId,
  ) => Effect.Effect<WaitingRun, never, Scope.Scope>
  readonly beginWait: (wait: WaitingRun) => Effect.Effect<Effect.Effect<void> | undefined>
  readonly pressedSubmit: (form: BlockId, origin: Origin) => PressedSubmit
}

export const makeNewWaits = (host: NewWaitsHost): NewWaits => {
  const { lock, runbook, runAt, documentsTaken, records, rendersEnd } = host
  const { readingAs, stillRendering } = host
  const { unsubmittedReadBy, notReady, blockersOf, formsReadThrough, asRefused } = host
  const { waitingRuns, isLive, isStopped, isSecondRun, lostRefusal, targetChecks } = host
  const { beginCheck, release, readsRendering, runPressOf, submitPressOf } = host

  const beginStart = (wait: WaitingRun): Effect.Effect<Effect.Effect<void> | undefined> =>
    Effect.suspend(() => {
      if (lostRefusal(wait) !== undefined) return Effect.succeed(undefined)
      if (isSecondRun(wait) || wait.unsubmitted.length > 0) return Effect.succeed(undefined)
      const ahead = wait.follows.flatMap(({ ended }) =>
        Deferred.isDoneUnsafe(ended) ? [] : [ended],
      )
      if (ahead.length === 0 && wait.renderRefusal === undefined) return beginCheck(wait)
      const rendered = Effect.forEach(ahead, (ended) => Deferred.await(ended), {
        discard: true,
      }).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            wait.behindSubmit = false
            return lostRefusal(wait) === undefined
              ? rendersEnd(() => readsRendering(wait))
              : Effect.void
          }),
        ),
      )
      const afterRenders = Effect.suspend(() =>
        isStopped(wait) || lostRefusal(wait) !== undefined || targetChecks(wait.block).length === 0
          ? Effect.void
          : Effect.flatMap(lock.withPermit(beginCheck(wait)), (check) => check ?? Effect.void),
      )
      return Effect.succeed(
        Effect.raceFirst(rendered, Deferred.await(wait.stopped)).pipe(Effect.andThen(afterRenders)),
      )
    })

  const beginWait = (wait: WaitingRun): Effect.Effect<Effect.Effect<void> | undefined> =>
    Effect.suspend(() => {
      const ending = endingOf(runAt(runbook().blockIndices.get(wait.block) ?? -1))
      if (ending === undefined) return beginStart(wait)
      wait.behindStop = true
      const begun = Effect.suspend(() => {
        if (isStopped(wait)) return Effect.succeed(undefined)
        wait.behindStop = false
        return beginStart(wait)
      })
      return Effect.succeed(
        Effect.raceFirst(Effect.exit(ending), Deferred.await(wait.stopped)).pipe(
          Effect.andThen(lock.withPermit(begun)),
          Effect.flatMap((waiting) => waiting ?? Effect.void),
        ),
      )
    })

  const supposedSubmitted = (submits: ReadonlyArray<WaitingRun>): ReadonlyMap<number, BlockForm> =>
    new Map(
      submits.flatMap(({ block, origin, values }) => {
        const index = runbook().blockIndices.get(block) ?? -1
        const held = records.get(index)?.form
        return held === undefined || values === undefined || values.documents !== documentsTaken()
          ? []
          : [
              [
                index,
                { ...held, submit: { state: "submitted", last: values.entries, by: origin } },
              ] as const,
            ]
      }),
    )

  const followedBy = (slot: Slot, presser: Origin, handed: ReadonlyArray<PressedSubmit>) => {
    const open = Array.from(waitingRuns).filter(
      (wait) => wait.submit !== undefined && wait.block !== slot.id && isLive(wait),
    )
    const followed =
      presser === "agent"
        ? Array.from(
            new Map(
              open.flatMap(({ block, submit }) =>
                submit === undefined ? [] : [[block, submit] as const],
              ),
            ).values(),
          )
        : handed
    if (followed.length === 0) return { follows: [], forms: NONE_SUPPOSED }
    const waiting = open.filter(({ submit }) => followed.some((one) => one === submit))
    const read = readingAs("trusted", () => formsReadThrough(slot), supposedSubmitted(waiting))
    const follows = followed.filter(({ form }) => form !== slot.id && read.has(form))
    return {
      follows,
      forms: supposedSubmitted(
        waiting.filter(({ submit }) => follows.some((one) => one === submit)),
      ),
    }
  }

  const pressedSubmit = (form: BlockId, origin: Origin): PressedSubmit => ({
    form,
    origin,
    ended: Deferred.makeUnsafe<void>(),
    wentThrough: false,
  })

  const waitingRun = (
    slot: Slot,
    origin: Origin,
    startsItself: boolean,
    order: RequestOrder,
    approval?: ApprovalId,
  ): Effect.Effect<WaitingRun, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const presser = approval === undefined ? origin : "person"
        const { follows, forms } = followedBy(slot, presser, order.follows ?? [])
        const press = () => {
          const late = stillRendering(slot)
          return {
            unsubmitted: unsubmittedReadBy(slot),
            asked:
              ifClass(slot.node, "task") !== undefined && Option.isSome(slot.runnable)
                ? runPressOf(slot, slot.runnable.value)
                : undefined,
            values: ifClass(slot.node, "form") === undefined ? undefined : submitPressOf(slot),
            renderRefusal:
              late === undefined
                ? undefined
                : asRefused(
                    slot,
                    notReady(slot, origin === "agent" ? blockersOf(slot) : undefined) ?? late,
                  ),
          }
        }
        const wait: WaitingRun = {
          ...(forms.size === 0 ? press() : readingAs("trusted", press, forms)),
          submit:
            ifClass(slot.node, "form") === undefined
              ? undefined
              : (order.pressed ?? pressedSubmit(slot.id, origin)),
          follows,
          behindSubmit: follows.some(({ ended }) => !Deferred.isDoneUnsafe(ended)),
          behindStop: false,
          block: slot.id,
          origin,
          startsItself,
          approval,
          approved: false,
          started: false,
          stopped: Deferred.makeUnsafe<StopAsked["action"]>(),
          checking: undefined,
          second: false,
        }
        waitingRuns.add(wait)
        return wait
      }),
      (wait) =>
        Effect.suspend(() =>
          waitingRuns.has(wait) ? lock.withPermit(release(wait)) : Effect.void,
        ),
    )

  return { waitingRun, beginWait, pressedSubmit }
}
