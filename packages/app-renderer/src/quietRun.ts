import { Struct } from "effect"
import { useEffect, useState } from "react"
import {
  type BlockView,
  type EditedFiles,
  ifClass,
  type NextFilesState,
  type RunId,
} from "@runbooks/core/protocol"
import { noticeOf } from "./files/pendingText.ts"
import { useEditedFiles, useNextFiles, usePresses } from "./following.ts"
import { type NextFilesDrawn, OF_THE_RUN, SHOWS_AT_LEAST_MILLIS } from "./runTiming.ts"

const QUIET_MILLIS = 500
const CHECK_HIDDEN_MILLIS = 1_000

type Task = Extract<BlockView, { readonly class: "task" }>

interface HeldRun {
  readonly phase: "none" | "quiet" | "loud"
  readonly run: RunId | undefined
  readonly before: Task | undefined
}
const NO_RUN: HeldRun = { phase: "none", run: undefined, before: undefined }

function runAfter(
  held: HeldRun,
  task: Task | undefined,
  nextFiles: NextFilesState | undefined,
): HeldRun {
  if (task?.byItself === true) {
    const run = task.log?.run
    if (held.phase !== "none") return held.run === run ? held : { ...held, run }
    return { ...held, phase: held.before === undefined ? "loud" : "quiet", run }
  }
  const renders = nextFiles !== undefined || held.before !== undefined
  const before = task?.status._tag === "Done" && renders ? task : undefined
  return held.phase === "none" && held.before === before ? held : { ...NO_RUN, before }
}

type Known = "checking" | "runs" | "between" | "nothing" | "noted" | "away" | "tells"

function knownOf(
  task: Task | undefined,
  { nextFiles, read }: NextFilesDrawn,
  choice: EditedFiles,
): Known {
  if (task?.byItself === true) return "runs"
  if (task?.status._tag !== "Done") return "tells"
  if (nextFiles === undefined) return task.canRun._tag === "Ready" ? "between" : "away"
  if (nextFiles._tag === "Rendering") return "checking"
  if (nextFiles._tag === "Failed" || read?._tag === "Failed") return "tells"
  if (read === undefined || read._tag === "Reading") return "checking"
  if (read.next.files.length === 0) return "nothing"
  const tone = noticeOf(read.next, choice)?.tone
  if (tone === undefined) return "between"
  return tone === "waits" ? "tells" : "noted"
}

type FilesPhase = "asIs" | "hidden" | "young" | "checking" | "over"

interface HeldFiles {
  readonly phase: FilesPhase
  readonly run: RunId | undefined
  readonly sendsNoVersion: NextFilesDrawn | undefined
}
const NO_FILES: HeldFiles = { phase: "asIs", run: undefined, sendsNoVersion: undefined }
const CHECKING: NextFilesDrawn = { nextFiles: { _tag: "Rendering" }, read: undefined }

function phaseAfter(phase: FilesPhase, known: Known, hides: boolean): FilesPhase {
  switch (known) {
    case "tells":
    case "noted":
    case "away":
      return "asIs"
    case "nothing":
      return phase === "young" || phase === "over" ? "over" : "asIs"
    case "between":
      return phase === "over" ? "young" : phase
    case "checking":
    case "runs":
      if (phase === "asIs") return hides ? "hidden" : "checking"
      return phase === "over" ? "young" : phase
  }
}

function filesAfter(
  held: HeldFiles,
  known: Known,
  now: NextFilesDrawn,
  runNow: RunId | undefined,
): HeldFiles {
  const phase = phaseAfter(held.phase, known, held.sendsNoVersion !== undefined)
  const sendsNoVersion =
    known === "tells"
      ? undefined
      : known === "nothing" || known === "noted"
        ? now
        : held.sendsNoVersion
  const run = phase === "asIs" ? undefined : runNow
  const same =
    held.phase === phase &&
    held.run === run &&
    held.sendsNoVersion?.nextFiles === sendsNoVersion?.nextFiles &&
    held.sendsNoVersion?.read === sendsNoVersion?.read
  return same ? held : { phase, run, sendsNoVersion }
}

const CLOCKS = {
  hides: CHECK_HIDDEN_MILLIS,
  between: QUIET_MILLIS,
  inView: SHOWS_AT_LEAST_MILLIS,
} as const
type Clock = keyof typeof CLOCKS

function clockOf(phase: FilesPhase, known: Known): Clock | undefined {
  if (phase === "asIs") return undefined
  if (known === "between") return "between"
  if (phase === "hidden") return known === "checking" ? "hides" : undefined
  return phase === "checking" ? undefined : "inView"
}

function phaseInTime(phase: FilesPhase, clock: Clock): FilesPhase {
  switch (clock) {
    case "hides":
      return phase === "hidden" ? "young" : phase
    case "between":
      return "asIs"
    case "inView":
      return phase === "young" ? "checking" : phase === "over" ? "asIs" : phase
  }
}

function drawnIn({ phase, sendsNoVersion }: HeldFiles, now: NextFilesDrawn): NextFilesDrawn {
  switch (phase) {
    case "asIs":
      return now
    case "hidden":
      return sendsNoVersion ?? now
    case "young":
    case "checking":
    case "over":
      return CHECKING
  }
}

const OF_A_QUIET_RUN = [...OF_THE_RUN, "log"] as const

export function useQuietRun(
  view: BlockView | undefined,
  nextFiles: NextFilesState | undefined,
  instructionMode: boolean,
): NextFilesDrawn & { readonly view: BlockView | undefined } {
  const given = ifClass(view, "task")
  const read = useNextFiles(given?.block, nextFiles)
  const choice = useEditedFiles()
  const [heldRun, setHeldRun] = useState(NO_RUN)
  const [heldFiles, setHeldFiles] = useState(NO_FILES)
  const pressed = usePresses({ id: given?.block }) > 0
  const asks =
    pressed || instructionMode || given?.question !== undefined || given?.approval !== undefined
  const task = asks ? undefined : given
  const now: NextFilesDrawn = { nextFiles, read }
  const running = runAfter(heldRun, task, nextFiles)
  if (running !== heldRun) setHeldRun(running)
  const known = knownOf(task, now, choice)
  const files = filesAfter(heldFiles, known, now, task?.log?.run)
  if (files !== heldFiles) setHeldFiles(files)
  const quiet = running.phase === "quiet"
  const quietRun = running.run
  useEffect(() => {
    if (!quiet) return
    const loud = (then: HeldRun): HeldRun =>
      then.phase === "quiet" && then.run === quietRun ? { ...then, phase: "loud" } : then
    const timer = setTimeout(() => setHeldRun(loud), QUIET_MILLIS)
    return () => clearTimeout(timer)
  }, [quiet, quietRun])
  const clock = clockOf(files.phase, known)
  const filesRun = files.run
  // Each letter typed in the form gives new fields, which starts the clock again.
  const typed = clock === "hides" ? task?.fields : undefined
  useEffect(() => {
    if (clock === undefined) return
    const later = (then: HeldFiles): HeldFiles =>
      then.run === filesRun ? { ...then, phase: phaseInTime(then.phase, clock) } : then
    const timer = setTimeout(() => setHeldFiles(later), CLOCKS[clock])
    return () => clearTimeout(timer)
  }, [clock, filesRun, typed])
  const drawn = known === "runs" && !quiet ? now : drawnIn(files, now)
  const { before } = running
  if (!quiet || task === undefined || before === undefined) return { view, ...drawn }
  return {
    view: { ...Struct.omit(task, OF_A_QUIET_RUN), ...Struct.pick(before, OF_A_QUIET_RUN) },
    ...drawn,
  }
}
