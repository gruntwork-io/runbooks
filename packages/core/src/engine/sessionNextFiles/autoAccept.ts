import { Effect, Exit, Option, Scope } from "effect"
import { newNextFilesVersion, NOTHING_KEPT, writesBeyond } from "../nextFiles.ts"
import type { EditedFiles, NextFilesVersion } from "../protocol.ts"
import type { Accepts, KeptRender, Session, Slot } from "../session.ts"
import type { NextFilesHost } from "../sessionNextFiles.ts"
import type { NextFilesFacts } from "./facts.ts"
import type { KeptRenders } from "./kept.ts"

interface AcceptingHost
  extends
    Pick<NextFilesHost, "options" | "lock" | "closing" | "runbook" | "records" | "runAt">,
    Pick<NextFilesHost, "update" | "runReadsOf" | "start">,
    Pick<NextFilesFacts, "readyForPerson" | "autoAccepts">,
    Pick<KeptRenders, "acceptsOf" | "keptAgain" | "renewKept" | "takeKept"> {}

export interface Accepting {
  readonly autoAccept: (index: number, version: NextFilesVersion) => Effect.Effect<void>
  readonly acceptingChanged: Session["acceptingChanged"]
}

export const makeAccepting = (host: AcceptingHost): Accepting => {
  const { options, lock, closing, runbook, records, runAt, update, runReadsOf, start } = host
  const { readyForPerson, autoAccepts, acceptsOf, keptAgain, renewKept, takeKept } = host

  const acceptRun = (slot: Slot, accepts: Accepts): Effect.Effect<void> => {
    if (Option.isNone(slot.runnable)) return Effect.void
    const runnable = slot.runnable.value
    return Effect.suspend(() => {
      if (!takeKept(slot.index, accepts.kept)) return Effect.void
      const read = runReadsOf(slot, runnable)
      return start(slot, runnable, undefined, undefined, accepts, "person", read, "byItself").pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Scope.close(accepts.kept.scope, Exit.void),
        ),
        Effect.asVoid,
      )
    })
  }

  const autoAccept = (index: number, version: NextFilesVersion): Effect.Effect<void> =>
    lock.withPermit(
      Effect.gen(function* () {
        const slot = runbook().slotAt.get(index)
        if (closing() || slot === undefined || !autoAccepts(slot, version)) return
        if (!(yield* options.autoAccept)) return
        const again = yield* keptAgain(slot)
        if (again === undefined || !autoAccepts(slot, again.version)) return
        const policy = yield* options.editedFiles
        const accepts = acceptsOf(index, again, policy)
        if (!writesBeyond(again.read, accepts.left)) return
        yield* acceptRun(slot, accepts)
      }),
    )

  const autoAcceptShown = Effect.suspend(() =>
    Effect.forEach(
      runbook().slots.flatMap((slot) => {
        const shown = records.get(slot.index)?.nextFiles?.shown
        return shown?._tag === "Rendered" ? [{ index: slot.index, version: shown.version }] : []
      }),
      ({ index, version }) => autoAccept(index, version),
      { discard: true },
    ),
  )

  const editedFilesChanged = (from: EditedFiles): Effect.Effect<void> =>
    Effect.forEach(
      runbook().slots,
      (slot) =>
        lock.withPermit(
          Effect.gen(function* () {
            if (closing()) return
            const again = yield* keptAgain(slot)
            const renewed =
              again === undefined
                ? undefined
                : yield* update((): KeptRender | undefined => {
                    const held = records.get(slot.index)?.nextFiles
                    return held?.kept === again
                      ? renewKept(slot.index, held, { ...again, version: newNextFilesVersion() })
                      : undefined
                  })
            const policy = yield* options.editedFiles
            const holding = new Set(from === "ask" ? records.get(slot.index)?.held.keys() : [])
            if (
              renewed !== undefined &&
              policy === "template" &&
              holding.size > 0 &&
              records.get(slot.index)?.readsChanged?.by.has("agent") !== true &&
              runAt(slot.index)?.state._tag === "Done" &&
              !(yield* options.instructionMode) &&
              readyForPerson(slot)
            )
              yield* acceptRun(slot, acceptsOf(slot.index, renewed, policy, holding))
            const blockRecord = records.get(slot.index)
            if (policy !== "ask" && blockRecord !== undefined) blockRecord.held = NOTHING_KEPT
          }),
        ),
      { discard: true },
    )

  const acceptingChanged: Session["acceptingChanged"] = (was) =>
    Effect.gen(function* () {
      if (closing()) return
      if ((yield* options.editedFiles) !== was.editedFiles)
        yield* editedFilesChanged(was.editedFiles)
      if (!was.autoAccept && (yield* options.autoAccept)) yield* autoAcceptShown
    })

  return { autoAccept, acceptingChanged }
}
