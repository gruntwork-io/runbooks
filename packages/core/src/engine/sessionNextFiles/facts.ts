import { TaskFailed } from "@runbooks/blocks-core/contract"
import { Option } from "effect"
import type { BlockNode } from "../../document/document.ts"
import type { NextFilesVersion } from "../protocol.ts"
import type { Slot } from "../session.ts"
import type { NextFilesHost } from "../sessionNextFiles.ts"

export interface NextFilesFacts {
  readonly declaresRender: (node: BlockNode) => boolean
  readonly rendersOutput: (node: BlockNode) => boolean
  readonly updatesRender: (slot: Slot) => boolean
  readonly keptVersion: (slot: Slot) => NextFilesVersion | undefined
  readonly failedCheck: (slot: Slot) => TaskFailed | undefined
  readonly readyForPerson: (slot: Slot) => boolean
  readonly autoAcceptable: (slot: Slot) => boolean
  readonly autoAccepts: (slot: Slot, version: NextFilesVersion) => boolean
}

export const makeNextFilesFacts = (
  host: Pick<
    NextFilesHost,
    "runbook" | "records" | "runAt" | "wroteAt" | "trusted" | "statusOf" | "keptDone"
  >,
): NextFilesFacts => {
  const { runbook, records, runAt, wroteAt, trusted, statusOf, keptDone } = host

  const keptVersion = (slot: Slot): NextFilesVersion | undefined => {
    const held = records.get(slot.index)?.nextFiles
    return held?.kept !== undefined &&
      held.shown._tag === "Rendered" &&
      held.shown.version === held.kept.version
      ? held.kept.version
      : undefined
  }

  const updatesRender = (slot: Slot): boolean =>
    rendersOutput(slot.node) && wroteAt(slot.index) !== undefined

  const failedCheck = (slot: Slot): TaskFailed | undefined => {
    const shown = records.get(slot.index)?.nextFiles?.shown
    return shown?._tag === "Failed" && updatesRender(slot)
      ? new TaskFailed({ message: shown.message })
      : undefined
  }

  const declaresRender = (node: BlockNode): boolean =>
    Option.exists(
      runbook().slotAt.get(node.index)?.runnable ?? Option.none(),
      ({ node: task }) => task.block.renderOutput !== undefined,
    )

  const rendersOutput = (node: BlockNode): boolean => trusted() && declaresRender(node)

  const readyForPerson = (slot: Slot): boolean => trusted() && !keptDone(slot, statusOf(slot))

  const autoAcceptable = (slot: Slot): boolean => {
    const since = records.get(slot.index)?.readsChanged
    return (
      runAt(slot.index)?.state._tag === "Done" &&
      since !== undefined &&
      since.by.has("person") &&
      !since.by.has("agent") &&
      Option.exists(slot.runnable, ({ node }) => node.block.question === undefined) &&
      readyForPerson(slot)
    )
  }

  const autoAccepts = (slot: Slot, version: NextFilesVersion): boolean => {
    const shown = records.get(slot.index)?.nextFiles?.shown
    return shown?._tag === "Rendered" && shown.version === version && autoAcceptable(slot)
  }

  return {
    declaresRender,
    rendersOutput,
    updatesRender,
    keptVersion,
    failedCheck,
    readyForPerson,
    autoAcceptable,
    autoAccepts,
  }
}
