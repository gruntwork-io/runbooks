import { Effect } from "effect"
import { heldBy, newNextFilesVersion } from "../nextFiles.ts"
import { type KeepResult, NoNextFiles, UnknownBlock } from "../protocol.ts"
import type { Session } from "../session.ts"
import type { NextFilesHost } from "../sessionNextFiles.ts"
import type { NextFilesFacts } from "./facts.ts"
import type { KeptRenders } from "./kept.ts"

interface NextFilesCommandsHost
  extends
    Pick<NextFilesHost, "options" | "lock" | "notClosing" | "taskSlot">,
    Pick<NextFilesHost, "runbook" | "records" | "runAt" | "update">,
    Pick<NextFilesFacts, "autoAcceptable">,
    Pick<KeptRenders, "keepingOf" | "keptAgain" | "renewKept"> {}

export type NextFilesCommands = Pick<Session, "getNextFiles" | "keepNextFiles">

export const makeNextFilesCommands = (host: NextFilesCommandsHost): NextFilesCommands => {
  const { options, lock, notClosing, taskSlot, runbook, records, runAt, update } = host
  const { autoAcceptable, keepingOf, keptAgain, renewKept } = host
  const { id } = options

  const getNextFiles: Session["getNextFiles"] = (block) =>
    Effect.gen(function* () {
      const policy = yield* options.editedFiles
      const autoAcceptOn = yield* options.autoAccept
      const instruction = yield* options.instructionMode
      const slot = runbook().slots.find((candidate) => candidate.id === block)
      if (slot === undefined) return yield* new UnknownBlock({ session: id, block })
      const blockRecord = records.get(slot.index)
      const { kept, shown } = blockRecord?.nextFiles ?? {}
      if (kept === undefined || shown?._tag !== "Rendered" || shown.version !== kept.version)
        return yield* new NoNextFiles({ block })
      const { edited, files, total } = kept.read
      const keeping = keepingOf(slot.index, kept)
      const holding = new Set(
        policy === "ask" && blockRecord !== undefined
          ? heldBy(kept.read, blockRecord.held, keeping).keys()
          : [],
      )
      const since = blockRecord?.readsChanged
      const waits = (() => {
        if (total - keeping.size - holding.size === 0) return undefined
        if (instruction) return "instructionMode" as const
        if (since?.by.has("agent") === true) return "agentChange" as const
        if (runAt(slot.index) === undefined) return "blockReset" as const
        if (!autoAcceptOn) return "autoAcceptOff" as const
        if (runAt(slot.index)?.state._tag === "Failed") return "lastRunFailed" as const
        if (since?.by.has("person") !== true) return "noPersonChange" as const
        return autoAcceptable(slot) ? undefined : ("autoAcceptOff" as const)
      })()
      return {
        version: kept.version,
        folder: kept.output,
        files: files.map((file) =>
          keeping.has(file.path)
            ? { ...file, state: "kept" as const }
            : holding.has(file.path)
              ? { ...file, state: "held" as const }
              : file,
        ),
        total,
        ...(edited.length === 0 ? {} : { edited: edited.length }),
        ...(holding.size === 0 ? {} : { held: holding.size }),
        ...(keeping.size === 0 ? {} : { kept: keeping.size }),
        ...(waits === undefined ? {} : { waits }),
        ...(blockRecord?.wroteNothing === true ? { wroteNothing: true as const } : {}),
      }
    })

  const keepNextFiles: Session["keepNextFiles"] = (block, nextFilesVersion, files) =>
    lock.withPermit(
      Effect.gen(function* () {
        yield* notClosing
        const slot = yield* taskSlot(block)
        const kept = yield* keptAgain(slot)
        if (kept === undefined || kept.version !== nextFilesVersion)
          return { _tag: "Refused", reason: { _tag: "NextFilesChanged" } } as const
        const { edited } = kept.read
        if (files.some((at) => !edited.includes(at)))
          return { _tag: "Refused", reason: { _tag: "NotOffered", offered: edited } } as const
        return yield* update((): KeepResult => {
          const held = records.get(slot.index)?.nextFiles
          if (held?.kept !== kept) return { _tag: "Refused", reason: { _tag: "NextFilesChanged" } }
          renewKept(slot.index, held, { ...kept, version: newNextFilesVersion() }, new Set(files))
          return { _tag: "Kept" }
        })
      }),
    )

  return { getNextFiles, keepNextFiles }
}
