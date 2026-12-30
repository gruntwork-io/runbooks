import { Struct } from "effect"
import { useEffect, useState } from "react"
import {
  type BlockId,
  type BlockView,
  type CanRun,
  canRunOf,
  ifClass,
  type NextFilesState,
} from "@runbooks/core/protocol"
import { useHeldRun } from "./following.ts"
import type { NextFilesShown } from "./nextFiles.ts"
import { type RowButtons, useRowButtons } from "./rowButtons.tsx"
import { useSlow } from "./useSlow.ts"

const STOP_COMES_AFTER_MILLIS = 500
export const SHOWS_AT_LEAST_MILLIS = 400
const RESET_COMES_AFTER_MILLIS = 1_000

type Task = Extract<BlockView, { readonly class: "task" }>

export interface NextFilesDrawn {
  readonly nextFiles: NextFilesState | undefined
  readonly read: NextFilesShown | undefined
}

export function runUnderWay(canRun: CanRun | undefined): boolean {
  switch (canRun?._tag) {
    case "Running":
    case "Starting":
      return true
    case "Ready":
      return canRun.checking !== undefined
    case "NeedsInput":
    case "Blocked":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
    case undefined:
      return false
    default: {
      const unhandled: never = canRun
      throw new Error(`The frame has no lock for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function useHeldBehind(view: Task | undefined): ReadonlyArray<BlockId> | undefined {
  const held = useHeldRun(view?.block)
  const offered = readyUnchecked(canRunOf(view))
  const slow = useSlow(offered && held !== undefined)
  return slow && offered ? held : undefined
}

const readyUnchecked = (canRun: CanRun | undefined): boolean =>
  canRun?._tag === "Ready" && canRun.checking === undefined

interface HeldLook {
  readonly phase: "none" | "young" | "old" | "over"
  readonly turn: number
  readonly run: Task | undefined
}
const NO_LOOK: HeldLook = { phase: "none", turn: 0, run: undefined }

function lookAfter(held: HeldLook, task: Task | undefined, instructionMode: boolean): HeldLook {
  if (task?.status._tag === "Running")
    switch (held.phase) {
      case "young":
      case "old":
        return held
      case "none":
      case "over":
        return { phase: "young", turn: held.turn + 1, run: task }
    }
  const holds =
    (held.phase === "young" || held.phase === "over") &&
    !instructionMode &&
    task !== undefined &&
    task.status._tag !== "Misconfigured" &&
    task.question === undefined &&
    task.approval === undefined
  if (holds) return held.phase === "over" ? held : { ...held, phase: "over" }
  return held.phase === "none" ? held : { ...NO_LOOK, turn: held.turn }
}

function lookInTime(held: HeldLook, turn: number): HeldLook {
  if (held.turn !== turn) return held
  switch (held.phase) {
    case "young":
      return { ...held, phase: "old", run: undefined }
    case "over":
      return { ...NO_LOOK, turn }
    case "none":
    case "old":
      return held
  }
}

export const OF_THE_RUN = [
  "status",
  "byItself",
  "canRun",
  "outputs",
  "fromEarlierRun",
  "files",
  "filesTruncated",
  "findings",
  "plan",
] as const

export function useSteadyShown(
  view: BlockView | undefined,
  shown: Partial<NextFilesDrawn> | undefined,
  instructionMode: boolean,
): NextFilesDrawn & { readonly view: BlockView | undefined } {
  const [held, setHeld] = useState(NO_LOOK)
  const task = ifClass(view, "task")
  const now = lookAfter(held, task, instructionMode)
  if (now !== held) setHeld(now)
  const { phase, turn, run } = now
  const counts = phase === "young" || phase === "over"
  useEffect(() => {
    if (!counts) return
    const timer = setTimeout(() => setHeld((then) => lookInTime(then, turn)), SHOWS_AT_LEAST_MILLIS)
    return () => clearTimeout(timer)
  }, [counts, turn])
  if (!counts || task === undefined || run === undefined)
    return { view, nextFiles: shown?.nextFiles, read: shown?.read }
  return {
    view: { ...Struct.omit(task, OF_THE_RUN), ...Struct.pick(run, OF_THE_RUN) },
    nextFiles: undefined,
    read: undefined,
  }
}

/** `away`: the row isn't drawn, or its step isn't known. `cleared`: Reset came after its second. */
type StopPhase = "away" | "none" | "unseen" | "young" | "seen" | "ended" | "gap" | "cleared"
export type StopShown = "none" | "unseen" | "shown" | "ended"

const STOP_OF: Readonly<Record<StopPhase, StopShown>> = {
  away: "none",
  none: "none",
  unseen: "unseen",
  young: "shown",
  seen: "shown",
  ended: "ended",
  gap: "none",
  cleared: "none",
}

const CLOCKS = {
  unseen: STOP_COMES_AFTER_MILLIS,
  inView: SHOWS_AT_LEAST_MILLIS,
  gap: RESET_COMES_AFTER_MILLIS,
} as const
/** `young` and `ended` share one, so the end of a run doesn't start it again. */
const CLOCK_OF: Readonly<Record<StopPhase, keyof typeof CLOCKS | undefined>> = {
  away: undefined,
  none: undefined,
  unseen: "unseen",
  young: "inView",
  seen: undefined,
  ended: "inView",
  gap: "gap",
  cleared: undefined,
}

function stopAfter(
  phase: StopPhase,
  underWay: boolean | undefined,
  rowDrawn: boolean,
  byItself: boolean,
  runLeft: boolean,
): StopPhase {
  if (underWay === undefined || (underWay && !rowDrawn)) return "away"
  switch (phase) {
    case "away":
      return underWay ? "young" : "none"
    case "none":
    case "gap":
    case "cleared":
      if (underWay) return byItself ? "young" : "unseen"
      return runLeft ? "gap" : phase
    case "unseen":
      return underWay ? phase : "none"
    case "young":
    case "ended":
      return underWay ? "young" : rowDrawn ? "ended" : "gap"
    case "seen":
      return underWay ? phase : "gap"
  }
}

function stopInTime(phase: StopPhase, clock: keyof typeof CLOCKS): StopPhase {
  if (CLOCK_OF[phase] !== clock) return phase
  switch (clock) {
    case "unseen":
      return "young"
    case "inView":
      return phase === "young" ? "seen" : "gap"
    case "gap":
      return "cleared"
  }
}

export interface StopTiming {
  readonly heldBy: ReadonlyArray<BlockId> | undefined
  readonly stop: StopShown
  readonly resets: boolean
  readonly fades: boolean
  readonly row: RowButtons
  readonly onFocus: () => void
}
export const NO_STOP = { stop: "none", resets: true, fades: false } as const

export function useStopTiming(view: BlockView | undefined, rowDrawn: boolean): StopTiming {
  const heldBy = useHeldBehind(ifClass(view, "task"))
  const row = useRowButtons()
  const [held, setHeld] = useState<StopPhase>("away")
  const [ranBefore, setRanBefore] = useState(false)
  const underWay =
    view === undefined ? undefined : heldBy !== undefined || runUnderWay(canRunOf(view))
  const runs = rowDrawn && row.given.run !== undefined
  if (runs !== ranBefore) setRanBefore(runs)
  const byItself = ifClass(view, "task")?.byItself === true
  const runLeft = rowDrawn && ranBefore && !runs
  const phase = stopAfter(held, underWay, rowDrawn, byItself, runLeft)
  if (phase !== held) setHeld(phase)
  const [turn, setTurn] = useState(0)
  if (runLeft && phase === "gap") setTurn(turn + 1)
  const clock = CLOCK_OF[phase]
  useEffect(() => {
    if (clock === undefined) return
    const timer = setTimeout(() => setHeld((then) => stopInTime(then, clock)), CLOCKS[clock])
    return () => clearTimeout(timer)
  }, [clock, turn])
  return {
    heldBy,
    stop: STOP_OF[phase],
    resets: phase === "none" || phase === "cleared",
    fades: phase === "cleared",
    row,
    onFocus: () => setHeld((then) => (then === "unseen" ? "young" : then)),
  }
}
