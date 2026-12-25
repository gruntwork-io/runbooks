import type { Notice } from "@runbooks/blocks-core/contract"
import { noticesWith } from "../blockWords.ts"
import type { Owning, Written } from "../nextFiles.ts"
import type { EngineEvent } from "../protocol.ts"
import type { Run, Slot, Wrote } from "../session.ts"
import type { RunsHost } from "../sessionRuns.ts"

export const wroteOf = (run: Run): Wrote => ({
  run: run.id,
  files: run.files,
  filesTruncated: run.filesTruncated,
  written: run.written,
})

export interface RunRecords {
  readonly wroteAt: (index: number) => Wrote | undefined
  readonly setWritten: (index: number, written: Written) => void
  readonly turnSeed: (index: number, seed: Written | undefined, turned: Owning) => void
  readonly isCurrent: (run: Run) => boolean
  readonly holderOf: (run: Run) => Slot | undefined
  readonly postNotice: (slot: Slot, notice: Notice, emit: (event: EngineEvent) => void) => void
  readonly clearNotices: (slot: Slot, emit: (event: EngineEvent) => void) => void
}

export const makeRunRecords = (
  host: Pick<RunsHost, "runbook" | "records" | "recordAt" | "runAt">,
): RunRecords => {
  const { runbook, records, recordAt, runAt } = host

  const wroteAt = (index: number): Wrote | undefined => {
    const run = runAt(index)
    return run === undefined ? records.get(index)?.wrote : wroteOf(run)
  }
  const setWritten = (index: number, written: Written) => {
    const run = runAt(index)
    if (run !== undefined) {
      run.written = written
      return
    }
    const record = records.get(index)
    if (record?.wrote !== undefined) record.wrote = { ...record.wrote, written }
  }
  const turnSeed = (index: number, seed: Written | undefined, turned: Owning) => {
    if (seed === undefined || !("seeded" in seed)) return
    setWritten(index, turned)
  }

  const isCurrent = (run: Run) => runAt(run.slot.index) === run

  const holderOf = (run: Run): Slot | undefined => {
    for (const [index, held] of records) if (held.run === run) return runbook().slotAt.get(index)
    return undefined
  }

  const postNotice = (slot: Slot, notice: Notice, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    blockRecord.notices = noticesWith(blockRecord.notices ?? [], notice)
    emit({ _tag: "NoticesChanged", block: slot.id })
  }

  const clearNotices = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    if (blockRecord.notices === undefined) return
    blockRecord.notices = undefined
    emit({ _tag: "NoticesChanged", block: slot.id })
  }

  return { wroteAt, setWritten, turnSeed, isCurrent, holderOf, postNotice, clearNotices }
}
