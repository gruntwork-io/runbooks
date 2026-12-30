import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { Deferred, Effect, Option, Scope } from "effect"
import { ApprovalId, type Follows, LIMITS, type Origin, type SubmitName } from "../protocol.ts"
import type {
  BlockForm,
  Followed,
  PressedSubmit,
  RequestOrder,
  Slot,
  StopAsked,
  WaitingRun,
} from "../session.ts"
import { NONE_SUPPOSED } from "../sessionReads/pass.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import type { Presses } from "./presses.ts"
import type { Waits } from "./waits.ts"

interface NewWaitsHost
  extends
    Pick<RequestsHost, "lock" | "runbook" | "documentsTaken" | "records" | "rendersEnd">,
    Pick<RequestsHost, "readingAs" | "stillRendering" | "unsubmittedReadBy" | "notReady">,
    Pick<RequestsHost, "blockersOf" | "formsReadThrough" | "asRefused">,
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
  readonly pressedSubmit: (
    form: BlockId,
    origin: Origin,
    name: SubmitName | undefined,
  ) => PressedSubmit
}

export const makeNewWaits = (host: NewWaitsHost): NewWaits => {
  const { lock, runbook, documentsTaken, records, rendersEnd, readingAs, stillRendering } = host
  const { unsubmittedReadBy, notReady, blockersOf, formsReadThrough, asRefused } = host
  const { waitingRuns, isLive, isStopped, isSecondRun, lostRefusal, targetChecks } = host
  const { beginCheck, release, readsRendering, runPressOf, submitPressOf } = host

  const namedSubmits = new Map<SubmitName, PressedSubmit>()

  const beginWait = (wait: WaitingRun): Effect.Effect<Effect.Effect<void> | undefined> =>
    Effect.suspend(() => {
      if (lostRefusal(wait) !== undefined) return Effect.succeed(undefined)
      if (isSecondRun(wait) || wait.unsubmitted.length > 0) return Effect.succeed(undefined)
      const ahead = wait.follows.flatMap(({ submit }) =>
        submit === undefined || Deferred.isDoneUnsafe(submit.ended) ? [] : [submit.ended],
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

  const followedBy = (slot: Slot, presser: Origin, named: Follows) => {
    const open = Array.from(waitingRuns).filter(
      (wait) => wait.submit !== undefined && wait.block !== slot.id && isLive(wait),
    )
    const followed: ReadonlyArray<Followed> =
      presser === "agent"
        ? Array.from(
            new Map(open.map(({ block, submit }) => [block, submit])),
            ([form, submit]) => ({ form, submit }),
          )
        : named.flatMap(({ form, submit: name }) => {
            const submit = namedSubmits.get(name)
            return submit?.origin === "agent"
              ? []
              : [{ form, submit: submit?.form === form ? submit : undefined }]
          })
    if (followed.length === 0) return { follows: [], forms: NONE_SUPPOSED }
    const waiting = open.filter((wait) => followed.some(({ submit }) => submit === wait.submit))
    const read = readingAs("trusted", () => formsReadThrough(slot), supposedSubmitted(waiting))
    const follows = followed.filter(({ form }) => form !== slot.id && read.has(form))
    return {
      follows,
      forms: supposedSubmitted(
        waiting.filter((wait) => follows.some(({ submit }) => submit === wait.submit)),
      ),
    }
  }

  const pressedSubmit = (
    form: BlockId,
    origin: Origin,
    name: SubmitName | undefined,
  ): PressedSubmit => {
    const submit = { form, origin, ended: Deferred.makeUnsafe<void>(), wentThrough: false }
    if (name === undefined) return submit
    namedSubmits.delete(name)
    namedSubmits.set(name, submit)
    for (const oldest of namedSubmits.keys()) {
      if (namedSubmits.size <= LIMITS.maxNamedSubmits) break
      namedSubmits.delete(oldest)
    }
    return submit
  }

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
              : (order.pressed ?? pressedSubmit(slot.id, origin, order.submit)),
          follows,
          behindSubmit: follows.some(
            ({ submit }) => submit !== undefined && !Deferred.isDoneUnsafe(submit.ended),
          ),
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
