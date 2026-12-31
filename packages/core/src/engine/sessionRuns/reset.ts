import { Option } from "effect"
import { NOTHING_KEPT } from "../nextFiles.ts"
import type { EngineEvent } from "../protocol.ts"
import type { Slot } from "../session.ts"
import { outputsOfRun } from "../sessionReads/outputs.ts"
import type { RunsHost } from "../sessionRuns.ts"
import { type RunRecords, wroteOf } from "./records.ts"

interface RunResetsHost extends Pick<RunsHost, "recordAt">, Pick<RunRecords, "clearNotices"> {}

export interface RunResets {
  readonly resetMarks: (slot: Slot, emit: (event: EngineEvent) => void) => void
  readonly resetRun: (slot: Slot, emit: (event: EngineEvent) => void) => void
}

export const makeRunResets = (host: RunResetsHost): RunResets => {
  const { recordAt, clearNotices } = host

  const resetMarks = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    const { form } = blockRecord
    if (form !== undefined && form.submit.state !== "never")
      form.submit = { state: "reset", last: form.submit.last }
    if (blockRecord.markedDone) {
      blockRecord.markedDone = false
      emit({ _tag: "MarkedDoneChanged", block: slot.id })
    }
  }

  const dropRun = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    const { run } = blockRecord
    if (run === undefined) return
    if (outputsOfRun(run) !== undefined) emit({ _tag: "OutputsWithdrawn", block: slot.id })
    if (Option.exists(slot.runnable, ({ node }) => node.block.renderOutput !== undefined))
      blockRecord.wrote = wroteOf(run)
    blockRecord.run = undefined
  }

  const resetRun = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    clearNotices(slot, emit)
    blockRecord.viewData = undefined
    blockRecord.held = NOTHING_KEPT
    blockRecord.wroteNothing = false
    dropRun(slot, emit)
  }

  return { resetMarks, resetRun }
}
