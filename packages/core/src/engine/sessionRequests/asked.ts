import { Option } from "effect"
import { type Form, sameEntered } from "../form.ts"
import type { Answer, NextFilesVersion } from "../protocol.ts"
import type { Run, RunAsked, Runnable, Slot, StopAsked, WaitingRun } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import { sameRecord } from "../sessionStore.ts"
import type { Waits } from "./waits.ts"

export type SameForm = (now: Form | undefined, then: Form | undefined) => boolean

/** What an approval shows the person holds only while its forms are the very ones. */
export const sameForm: SameForm = (now, then) => now === then

/** A question holds while what is entered in its forms stays. */
export const sameFormEntered: SameForm = (now, then) =>
  now === then || (now !== undefined && then !== undefined && sameEntered(now, then))

interface AskedHost
  extends
    Pick<RequestsHost, "runbook" | "recordAt" | "runAt" | "readsOf" | "upstreamOf">,
    Pick<RequestsHost, "notReady" | "hiddenAt">,
    Pick<Waits, "personsWait"> {
  readonly waitingRuns: ReadonlySet<WaitingRun>
}

export interface Asked {
  readonly copyFor: (slot: Slot) => number | undefined
  readonly stopAsked: (slot: Slot, action: StopAsked["action"]) => StopAsked
  readonly holdsPersons: (slot: Slot) => boolean
  readonly runHolds: (slot: Slot, asked: RunAsked, formsHold: SameForm) => boolean
  readonly runAsked: (
    slot: Slot,
    runnable: Runnable,
    answer: Answer | undefined,
    nextFilesVersion: NextFilesVersion | undefined,
  ) => RunAsked
  readonly moveStop: (slot: Slot, started: WaitingRun | undefined) => void
  readonly overtakeWaits: (slot: Slot, wait: WaitingRun | undefined) => void
}

export const makeAsked = (host: AskedHost): Asked => {
  const { runbook, recordAt, runAt, readsOf, upstreamOf, notReady, hiddenAt } = host
  const { waitingRuns, personsWait } = host

  const copyFor = (slot: Slot): number | undefined =>
    runbook().scriptBlocks.has(slot.index) ? runbook().copy.version : undefined

  const stopAsked = (slot: Slot, action: StopAsked["action"]): StopAsked => {
    const { run, form, markedDone } = recordAt(slot.index)
    const covers = run?.state._tag === "Running" ? undefined : personsWait(slot.id)
    return {
      _tag: "stop",
      action,
      covers,
      run,
      state: run?.state._tag,
      submit: form?.submit,
      markedDone,
    }
  }

  const keepsPersons = (run: Run | undefined): boolean =>
    (run?.state._tag === "Running" || run?.state._tag === "Failed") &&
    Option.isSome(run.state.kept) &&
    run.keptBy !== "agent"

  /** What a reset would drop that a person started, submitted or marked. */
  const holdsPersons = (slot: Slot): boolean => {
    const { run, form, markedDone } = recordAt(slot.index)
    return (
      markedDone ||
      (run !== undefined && run.origin !== "agent") ||
      personsWait(slot.id) !== undefined ||
      keepsPersons(run) ||
      (form?.submit.state === "submitted" && form.submit.by !== "agent")
    )
  }

  const runHolds = (slot: Slot, asked: RunAsked, formsHold: SameForm): boolean => {
    const reads = readsOf(slot)
    return (
      runAt(slot.index) === asked.run &&
      copyFor(slot) === asked.copy &&
      reads.every((read, i) => {
        const then = asked.reads[i]
        return (
          read === then || (Array.isArray(read) && Array.isArray(then) && formsHold(read, then))
        )
      }) &&
      upstreamOf(slot).every((now, i) => {
        const then = asked.upstream[i]
        return (
          now.credential === then?.credential &&
          formsHold(now.form, then?.form) &&
          sameRecord(now.roleIds, then?.roleIds ?? {})
        )
      }) &&
      notReady(slot) === undefined &&
      !hiddenAt(slot.index)
    )
  }

  const runAsked = (
    slot: Slot,
    runnable: Runnable,
    answer: Answer | undefined,
    nextFilesVersion: NextFilesVersion | undefined,
  ): RunAsked => ({
    _tag: "run",
    runnable,
    run: runAt(slot.index),
    reads: readsOf(slot),
    upstream: upstreamOf(slot),
    answer,
    nextFilesVersion,
    copy: copyFor(slot),
  })

  const moveStop = (slot: Slot, started: WaitingRun | undefined): void => {
    const blockRecord = recordAt(slot.index)
    const { request } = blockRecord
    if (request?._tag !== "Approval") return
    const { asked } = request.pending
    if (asked._tag === "stop" && asked.covers !== undefined && asked.covers === started)
      blockRecord.request = {
        ...request,
        pending: { ...request.pending, asked: stopAsked(slot, asked.action) },
      }
  }

  const overtakeWaits = (slot: Slot, wait: WaitingRun | undefined): void => {
    if (wait !== undefined) wait.started = true
    for (const other of waitingRuns)
      if (other !== wait && other.block === slot.id && other.startsItself) other.second = true
    moveStop(slot, wait)
  }

  return { copyFor, stopAsked, holdsPersons, runHolds, runAsked, moveStop, overtakeWaits }
}
