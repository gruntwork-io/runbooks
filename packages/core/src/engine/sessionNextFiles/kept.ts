import { Effect, Result, Scope } from "effect"
import {
  cutIn,
  heldBy,
  heldLeft,
  type Keeps,
  keepsIn,
  keptBy,
  keptIn,
  leftBy,
  leftExcept,
  newNextFilesVersion,
  NOTHING_KEPT,
  ownedIn,
  renderFailure,
  sameKeeps,
  withoutPerson,
  writesBeyond,
  type Written,
  writtenIn,
} from "../nextFiles.ts"
import type { EditedFiles, NextFilesVersion, Origin } from "../protocol.ts"
import type { Accepts, KeptRender, NextFilesHeld, Slot } from "../session.ts"
import type { NextFilesHost } from "../sessionNextFiles.ts"
import type { NextFilesFacts } from "./facts.ts"

interface KeptRendersHost
  extends
    Pick<NextFilesHost, "runbook" | "records" | "recordAt" | "trustedRunner" | "update">,
    Pick<NextFilesHost, "wroteAt" | "setWritten" | "editedPolicy" | "autoAccepting">,
    Pick<NextFilesFacts, "keptVersion" | "updatesRender" | "autoAcceptable"> {}

export interface KeptRenders {
  readonly unkeep: (index: number) => void
  readonly takeUnkept: () => ReadonlyArray<Scope.Closeable>
  readonly keepingOf: (index: number, render: KeptRender) => ReadonlySet<string>
  readonly acceptsOf: (
    index: number,
    render: KeptRender,
    policy: EditedFiles,
    only?: ReadonlySet<string>,
  ) => Accepts
  readonly settleReadsChanged: (index: number, render: KeptRender | undefined) => void
  readonly settleRead: (index: number, render: KeptRender) => void
  readonly renewKept: (
    index: number,
    held: NextFilesHeld,
    renewed: KeptRender,
    adding?: ReadonlySet<string>,
  ) => KeptRender
  readonly keptAgain: (slot: Slot) => Effect.Effect<KeptRender | undefined>
  readonly nextFilesFor: (
    slot: Slot,
    origin: Origin,
    version: NextFilesVersion | undefined,
  ) => Effect.Effect<
    { readonly _tag: "Changed" } | { readonly _tag: "Same"; readonly kept: KeptRender } | undefined
  >
  readonly takeKept: (index: number, render: KeptRender) => boolean
  readonly settleFilesAtStart: (index: number, accepts: Accepts | undefined) => void
  readonly settleKeptElsewhere: (index: number, before: Written | undefined, output: string) => void
}

export const makeKeptRenders = (host: KeptRendersHost): KeptRenders => {
  const { runbook, records, recordAt, trustedRunner, update, wroteAt, setWritten } = host
  const { editedPolicy, autoAccepting, keptVersion, updatesRender, autoAcceptable } = host

  let unkept: Scope.Closeable[] = []

  const keepsOf = (index: number, output: string): Keeps => {
    const written = wroteAt(index)?.written
    if (writtenIn(written, output) !== undefined) return keepsIn(written, output)
    return records.get(index)?.keptElsewhere.get(output) ?? NOTHING_KEPT
  }

  const keepingOf = (index: number, render: KeptRender): ReadonlySet<string> =>
    keptIn(render.read, keepsOf(index, render.output))

  const acceptsOf = (
    index: number,
    render: KeptRender,
    policy: EditedFiles,
    only?: ReadonlySet<string>,
  ): Accepts => {
    const keeps = keepsOf(index, render.output)
    const keeping = keptIn(render.read, keeps)
    return {
      kept: render,
      left:
        only === undefined ? leftBy(render.read, keeping, policy) : leftExcept(render.read, only),
      keeps,
      keeping,
      ...(only === undefined ? {} : { only }),
    }
  }

  const settleKeeps = (
    index: number,
    render: KeptRender,
    adding: ReadonlySet<string> = new Set(),
  ) => {
    const written = wroteAt(index)?.written
    const blockRecord = recordAt(index)
    const had = keepsOf(index, render.output)
    const now = keptBy(render.read, had, editedPolicy(), adding)
    if (writtenIn(written, render.output) === undefined) {
      if (now.size === 0) blockRecord.keptElsewhere.delete(render.output)
      else blockRecord.keptElsewhere.set(render.output, now)
      return
    }
    if (sameKeeps(had, now)) return
    setWritten(index, {
      output: render.output,
      files: ownedIn(written, render.output),
      kept: now,
      ...cutIn(written, render.output),
    })
  }

  const settleReadsChanged = (index: number, render: KeptRender | undefined) => {
    const blockRecord = records.get(index)
    if (blockRecord === undefined) return
    if (render === undefined) {
      blockRecord.readsChanged = withoutPerson(blockRecord.readsChanged)
      return
    }
    const keeping = keepingOf(index, render)
    const marked = blockRecord.readsChanged
    const byPerson =
      blockRecord.run !== undefined && marked?.by.has("person") === true && marked.ranSince !== true
    if (!writesBeyond(render.read, keeping)) {
      if (byPerson && render.read.writes.length + render.read.removed.length > 0)
        blockRecord.wroteNothing = true
      blockRecord.readsChanged = withoutPerson(blockRecord.readsChanged)
      return
    }
    const left = leftBy(render.read, keeping, editedPolicy())
    if (writesBeyond(render.read, left)) return
    const slot = runbook().slotAt.get(index)
    if (autoAccepting() && slot !== undefined && autoAcceptable(slot)) {
      blockRecord.held = heldLeft(render.read, left, keeping)
      if (byPerson) blockRecord.wroteNothing = true
    }
    blockRecord.readsChanged = withoutPerson(blockRecord.readsChanged)
  }

  const settleHeld = (index: number, render: KeptRender) => {
    const blockRecord = records.get(index)
    if (blockRecord !== undefined)
      blockRecord.held = heldBy(render.read, blockRecord.held, keepingOf(index, render))
  }

  const settleRead = (index: number, render: KeptRender, adding?: ReadonlySet<string>) => {
    settleKeeps(index, render, adding)
    settleHeld(index, render)
    settleReadsChanged(index, render)
  }

  const renewKept = (
    index: number,
    held: NextFilesHeld,
    renewed: KeptRender,
    adding?: ReadonlySet<string>,
  ): KeptRender => {
    settleRead(index, renewed, adding)
    held.kept = renewed
    held.shown = { _tag: "Rendered", version: renewed.version }
    return renewed
  }

  const keptAgain = (slot: Slot): Effect.Effect<KeptRender | undefined> =>
    Effect.gen(function* () {
      const kept = records.get(slot.index)?.nextFiles?.kept
      const runner = trustedRunner()
      if (kept === undefined || keptVersion(slot) === undefined || runner === undefined)
        return undefined
      const again = yield* Effect.result(
        runner.readNextFiles(kept.folder, kept.output, kept.owned, kept.cut === true),
      )
      if (Result.isSuccess(again) && again.success.disk === kept.read.disk)
        return records.get(slot.index)?.nextFiles?.kept === kept ? kept : undefined
      return yield* update((): KeptRender | undefined => {
        const held = records.get(slot.index)?.nextFiles
        if (held === undefined || held.kept !== kept) return undefined
        if (Result.isFailure(again)) {
          settleReadsChanged(slot.index, undefined)
          unkeep(slot.index)
          held.shown = { _tag: "Failed", message: renderFailure(again.failure) }
          return undefined
        }
        return renewKept(slot.index, held, {
          ...kept,
          version: newNextFilesVersion(),
          read: again.success,
        })
      })
    })

  const nextFilesFor = (
    slot: Slot,
    origin: Origin,
    version: NextFilesVersion | undefined,
  ): Effect.Effect<
    { readonly _tag: "Changed" } | { readonly _tag: "Same"; readonly kept: KeptRender } | undefined
  > =>
    Effect.gen(function* () {
      // No version to hold the run to, so it renders anew.
      if (version === undefined && (origin !== "agent" || !updatesRender(slot))) return undefined
      const kept = yield* keptAgain(slot)
      return kept === undefined || (version !== undefined && kept.version !== version)
        ? ({ _tag: "Changed" } as const)
        : ({ _tag: "Same", kept } as const)
    })

  const takeKept = (index: number, render: KeptRender): boolean => {
    const held = records.get(index)?.nextFiles
    if (held?.kept !== render) return false
    held.kept = undefined
    return true
  }

  const unkeep = (index: number) => {
    const held = records.get(index)?.nextFiles
    if (held?.kept === undefined) return
    unkept.push(held.kept.scope)
    held.kept = undefined
  }

  const takeUnkept = (): ReadonlyArray<Scope.Closeable> => {
    const taken = unkept
    unkept = []
    return taken
  }

  const heldAfterAccept = (held: Keeps, { kept, left, keeping, only }: Accepts): Keeps =>
    only === undefined
      ? heldLeft(kept.read, left, keeping)
      : new Map([...held].filter(([at]) => !only.has(at)))

  const settleFilesAtStart = (index: number, accepts: Accepts | undefined): void => {
    const blockRecord = recordAt(index)
    blockRecord.wroteNothing = false
    if (accepts !== undefined) blockRecord.held = heldAfterAccept(blockRecord.held, accepts)
    if (accepts === undefined || [...accepts.left].every((path) => accepts.keeping.has(path)))
      blockRecord.readsChanged = undefined
    else if (blockRecord.readsChanged !== undefined)
      blockRecord.readsChanged = { ...blockRecord.readsChanged, ranSince: true }
  }

  const settleKeptElsewhere = (
    index: number,
    before: Written | undefined,
    output: string,
  ): void => {
    const elsewhere = recordAt(index).keptElsewhere
    elsewhere.delete(output)
    if (
      before !== undefined &&
      "output" in before &&
      before.output !== output &&
      before.kept.size > 0
    )
      elsewhere.set(before.output, before.kept)
  }

  return {
    unkeep,
    takeUnkept,
    keepingOf,
    acceptsOf,
    settleReadsChanged,
    settleRead,
    renewKept,
    keptAgain,
    nextFilesFor,
    takeKept,
    settleFilesAtStart,
    settleKeptElsewhere,
  }
}
