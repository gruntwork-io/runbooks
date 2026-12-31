import type { BlockId } from "@runbooks/blocks-core/contract"
import { Blocker } from "@runbooks/blocks-core/status"
import { Array as Arr, Cause, Deferred, Effect, Exit, Fiber } from "effect"
import type { Origin, Refusal } from "../protocol.ts"
import type { PressedSubmit, Run, Slot, StopAsked, WaitingRun } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import type { PendingRun } from "../sessionReads/status.ts"
import type { OpenRequests } from "./requests.ts"

interface WaitsHost
  extends
    Pick<RequestsHost, "scope" | "runbook" | "credentials" | "update" | "closing">,
    Pick<RequestsHost, "submitStateOf" | "rolesNeededBy" | "ignoresTargetsOf">,
    Pick<RequestsHost, "notReady" | "statusOf">,
    Pick<OpenRequests, "approvalOf"> {}

export interface Waits {
  readonly waitingRuns: Set<WaitingRun>
  readonly targetChecks: (
    block: BlockId,
  ) => ReadonlyArray<{ readonly signIn: BlockId; readonly check: Effect.Effect<void> }>
  readonly isStopped: (wait: WaitingRun) => boolean
  readonly isLive: (wait: WaitingRun) => boolean
  readonly liveWaits: (block: BlockId) => ReadonlyArray<WaitingRun>
  readonly letThroughWaits: () => boolean
  readonly personsWait: (block: BlockId) => WaitingRun | undefined
  readonly checkingSignIns: (block: BlockId) => Arr.NonEmptyReadonlyArray<BlockId> | undefined
  readonly pendingRunOf: (block: BlockId) => PendingRun
  readonly isSecondRun: (wait: WaitingRun) => boolean
  readonly beginCheck: (wait: WaitingRun) => Effect.Effect<Effect.Effect<void> | undefined>
  readonly lostRefusal: (wait: WaitingRun) => Refusal | undefined
  readonly release: (wait: WaitingRun) => Effect.Effect<void>
  readonly stoppedRun: (
    wait: WaitingRun,
  ) => Effect.Effect<{ readonly _tag: "Refused"; readonly reason: Refusal } | undefined>
  readonly stopWaiting: (
    slot: Slot,
    action: StopAsked["action"],
    only?: Origin,
  ) => Effect.Effect<boolean>
}

export const endingOf = (run: Run | undefined): Effect.Effect<void> | undefined =>
  run?.state._tag === "Running" ? run.state.ending : undefined

export const makeWaits = (host: WaitsHost): Waits => {
  const { scope, runbook, credentials, update, closing, approvalOf } = host
  const { submitStateOf, rolesNeededBy, ignoresTargetsOf, notReady, statusOf } = host

  const waitingRuns = new Set<WaitingRun>()

  const targetChecks = (
    block: BlockId,
  ): ReadonlyArray<{ readonly signIn: BlockId; readonly check: Effect.Effect<void> }> => {
    const slot = runbook().slots.find((candidate) => candidate.id === block)
    if (slot === undefined) return []
    if (notReady(slot) !== undefined || statusOf(slot)?._tag === "Running") return []
    return rolesNeededBy(slot).flatMap(({ signIn, wanted }) => {
      const state = credentials.stateOf(signIn.index)
      const check =
        state?._tag === "Ready" && ignoresTargetsOf(state)
          ? undefined
          : credentials.recheck(signIn.index, wanted)
      return check === undefined ? [] : [{ signIn: signIn.id, check }]
    })
  }

  const isStopped = (wait: WaitingRun): boolean => Deferred.isDoneUnsafe(wait.stopped)

  const isLive = (wait: WaitingRun): boolean =>
    !isStopped(wait) &&
    !wait.second &&
    (wait.approval === undefined ||
      wait.approved ||
      approvalOf(wait.block)?.approval.approval === wait.approval)

  const liveWaits = (block: BlockId): ReadonlyArray<WaitingRun> =>
    Array.from(waitingRuns).filter((wait) => wait.block === block && isLive(wait))

  const letThroughWaits = (): boolean =>
    Array.from(waitingRuns).some(
      (wait) => wait.asked !== undefined && wait.unsubmitted.length === 0 && isLive(wait),
    )

  const personsWait = (block: BlockId): WaitingRun | undefined =>
    liveWaits(block).find(({ origin }) => origin === "person")

  const checkingWaits = (block: BlockId): ReadonlyArray<WaitingRun> =>
    liveWaits(block).filter(({ checking }) => checking !== undefined)

  const signInsOf = (waits: ReadonlyArray<WaitingRun>) => {
    const [first, ...rest] = new Set(waits.flatMap(({ checking }) => checking ?? []))
    return first === undefined ? {} : { checking: [first, ...rest] as const }
  }

  const checkingSignIns = (block: BlockId): Arr.NonEmptyReadonlyArray<BlockId> | undefined =>
    signInsOf(checkingWaits(block)).checking

  const pendingRunOf = (block: BlockId): PendingRun => {
    const waits = liveWaits(block)
    const starting = waits.filter(
      ({ started, approved, startsItself, checking }) =>
        !started && (approved || (startsItself && checking !== undefined)),
    )
    return {
      ...(starting.length === 0 ? {} : { starting: signInsOf(starting) }),
      ...signInsOf(waits.filter(({ startsItself }) => !startsItself)),
    }
  }

  const isSecondRun = (wait: WaitingRun): boolean => {
    wait.second ||=
      wait.approval === undefined &&
      checkingWaits(wait.block).some((other) => other !== wait && other.startsItself)
    return wait.second
  }

  const oneChecked = (wait: WaitingRun, signIn: BlockId): Effect.Effect<void> =>
    Effect.suspend(() => {
      const [first, ...rest] = wait.checking?.filter((other) => other !== signIn) ?? []
      if (first === undefined || !waitingRuns.has(wait)) return Effect.void
      wait.checking = [first, ...rest]
      return update(() => undefined)
    })

  // The checks run in the session's scope, so neither a stop nor an interrupted request
  // interrupts one: a provider interrupted in `reach` is retired.
  const beginCheck = (wait: WaitingRun): Effect.Effect<Effect.Effect<void> | undefined> =>
    Effect.gen(function* () {
      if (closing() || isStopped(wait) || isSecondRun(wait)) return undefined
      const checks = targetChecks(wait.block)
      if (!Arr.isReadonlyArrayNonEmpty(checks)) return undefined
      wait.checking = Arr.map(checks, ({ signIn }) => signIn)
      yield* update(() => undefined)
      const checked = yield* Effect.forkIn(
        Effect.forEach(
          checks,
          ({ signIn, check }) => Effect.andThen(check, oneChecked(wait, signIn)),
          { concurrency: "unbounded", discard: true },
        ),
        scope,
      )
      return Effect.asVoid(
        Effect.raceFirst(
          Effect.flatMap(Fiber.await(checked), (exit) =>
            Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
              ? Effect.failCause(exit.cause)
              : Effect.void,
          ),
          Deferred.await(wait.stopped),
        ),
      )
    })

  const isLost = ({ form, ended, wentThrough }: PressedSubmit): boolean =>
    Deferred.isDoneUnsafe(ended) &&
    (!wentThrough || submitStateOf(runbook().blockIndices.get(form) ?? -1) !== "submitted")

  const lostRefusal = ({ follows }: WaitingRun): Refusal | undefined => {
    const lost = follows.filter(isLost)
    const by = lost.map(({ form }): Blocker => ({
      _tag: "WaitingFor",
      block: form,
      capability: "values",
    }))
    if (!Arr.isArrayNonEmpty(by)) return undefined
    const refusedForms = lost.flatMap(({ form, refused }) => (refused ? [form] : []))
    return {
      _tag: "Blocked",
      by,
      ...(Arr.isArrayNonEmpty(refusedForms) ? { refusedForms } : {}),
    }
  }

  const release = (wait: WaitingRun): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (wait.submit !== undefined) Deferred.doneUnsafe(wait.submit.ended, Effect.void)
      return waitingRuns.delete(wait) &&
        (wait.renderRefusal !== undefined ||
          wait.checking !== undefined ||
          wait.follows.length > 0) &&
        !closing()
        ? update(() => undefined)
        : Effect.void
    })

  const stoppedRun = (wait: WaitingRun) =>
    isStopped(wait)
      ? Effect.map(Deferred.await(wait.stopped), (action) => {
          const reason: Refusal =
            wait.checking === undefined &&
            wait.renderRefusal !== undefined &&
            !wait.behindSubmit &&
            !wait.behindStop
              ? wait.renderRefusal
              : { _tag: "Stopped", action }
          return { _tag: "Refused", reason } as const
        })
      : Effect.succeed(undefined)

  const stopWaiting = (
    slot: Slot,
    action: StopAsked["action"],
    only?: Origin,
  ): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      const found = Array.from(waitingRuns).filter(
        (wait) =>
          wait.block === slot.id && isLive(wait) && (only === undefined || wait.origin === only),
      )
      for (const { stopped } of found) Deferred.doneUnsafe(stopped, Effect.succeed(action))
      return found.some(({ checking }) => checking !== undefined)
        ? Effect.as(
            update(() => undefined),
            true,
          )
        : Effect.succeed(found.length > 0)
    })

  return {
    waitingRuns,
    targetChecks,
    isStopped,
    isLive,
    liveWaits,
    letThroughWaits,
    personsWait,
    checkingSignIns,
    pendingRunOf,
    isSecondRun,
    beginCheck,
    lostRefusal,
    release,
    stoppedRun,
    stopWaiting,
  }
}
