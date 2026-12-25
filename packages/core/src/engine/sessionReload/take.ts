import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { Effect, PubSub, Schema } from "effect"
import { ConfigWarning } from "../../document/configError.ts"
import { sameFiles } from "../filesOnDisk.ts"
import { fieldViews, sameUneditedPrefills } from "../form.ts"
import { keepKeyOf } from "../nodeReads.ts"
import type { ParsedRunbook, ReloadBy, ReloadResult, RunbookReload, Slot } from "../session.ts"
import { outputsOfRun } from "../sessionReads/outputs.ts"
import type { ReloadHost } from "../sessionReload.ts"
import { sameRecord } from "../sessionStore.ts"
import type { HeldReload } from "./held.ts"
import type { NamedFiles } from "./namedFiles.ts"
import { type Before, NEW, reloadedRecord } from "./records.ts"

const RECORD_FIELDS = Object.keys(reloadedRecord(NEW, undefined))
const sameWarnings = Schema.toEquivalence(Schema.Array(ConfigWarning))

interface TakingHost
  extends
    Pick<ReloadHost, "runbook" | "setRunbook" | "copyAfter" | "readNext">,
    Pick<ReloadHost, "records" | "recordAt" | "runAt" | "startingOver">,
    Pick<ReloadHost, "credentials" | "store" | "saving" | "formNowAt" | "formSourcesOf">,
    Pick<ReloadHost, "unkeep" | "withdrawAtReload" | "trustState" | "trustAfterReload">,
    Pick<ReloadHost, "viewDataAskOf" | "logFields" | "update" | "changed" | "tally">,
    Pick<NamedFiles, "disk" | "refreshOnDisk">,
    Pick<HeldReload, "runningIds"> {}

export interface Taking {
  readonly documentsTaken: () => number
  readonly isReloading: () => boolean
  readonly takeDocument: (
    next: ParsedRunbook,
    by: ReloadBy | "person",
  ) => Effect.Effect<ReloadResult>
  readonly askedByPerson: <E>(
    reread: Effect.Effect<RunbookReload, E>,
  ) => Effect.Effect<RunbookReload, E>
}

export const makeTaking = (host: TakingHost): Taking => {
  const { runbook, setRunbook, copyAfter, readNext, records, recordAt, runAt, startingOver } = host
  const { credentials, store, saving, formNowAt, formSourcesOf, unkeep, withdrawAtReload } = host
  const { trustState, trustAfterReload, viewDataAskOf, logFields, update, changed, tally } = host
  const { disk, refreshOnDisk, runningIds } = host

  let rereadsAsked = 0
  let documentCount = 0
  const documentsTaken = () => documentCount

  let reloading = false
  const isReloading = () => reloading

  const storeSizes = (): Readonly<Record<string, number>> => {
    const held: Record<string, number> = { records: records.size }
    for (const field of RECORD_FIELDS) held[`records.${field}`] = 0
    for (const blockRecord of records.values())
      for (const [field, value] of Object.entries(blockRecord))
        if (value !== undefined && !(value instanceof Map && value.size === 0))
          held[`records.${field}`] = (held[`records.${field}`] ?? 0) + 1
    return {
      ...held,
      ...credentials.storeSizes(),
      ...saving.storeSizes(),
      startingOver: startingOver.size,
      disk: disk.size,
    }
  }

  const takeDocument = (
    next: ParsedRunbook,
    by: ReloadBy | "person",
  ): Effect.Effect<ReloadResult> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        // A file missing before and outside the folder now hashes the same, and reads differently.
        if (
          next.document.hash.combined === runbook().document.hash.combined &&
          sameFiles(next.files, runbook().files)
        ) {
          const copy = copyAfter(next.runbookFolder)
          const copyChanged = copy.version !== runbook().copy.version
          setRunbook({ ...runbook(), copy })
          const { warnings } = next.document
          const warned = !sameWarnings(warnings, runbook().document.warnings)
          if (copyChanged || warned)
            yield* update((emit) => {
              if (!warned) return
              setRunbook({
                ...runbook(),
                document: { ...runbook().document, warnings },
                documentView: { ...runbook().documentView, warnings },
              })
              emit({ _tag: "DocumentChanged", hash: runbook().document.hash.combined })
            })
          return { _tag: "Unchanged" } as const
        }
        const [first, ...rest] = runningIds()
        if (first !== undefined) return { _tag: "Running", blocks: [first, ...rest] } as const
        const sizesBefore = storeSizes()
        const hashChanged = next.document.hash.combined !== runbook().document.hash.combined

        const { taken, forms } = yield* readNext(next)
        const before = new Map([...runbook().slots].reverse().map((slot) => [slot.id, slot]))
        const still = new Set(taken.slots.map((slot) => slot.id))
        const removed = runbook()
          .slots.filter((slot) => !still.has(slot.id))
          .map((slot) => slot.id)
        const kept = new Set(
          taken.slots.flatMap((slot) => {
            const was = before.get(slot.id)
            const key = keepKeyOf(slot.node)
            const nowBefore = was === undefined ? undefined : records.get(was.index)?.form?.now
            return was !== undefined &&
              key !== undefined &&
              key === keepKeyOf(was.node) &&
              sameUneditedPrefills(nowBefore ?? [], forms.get(slot.index) ?? []) &&
              sameRecord(
                runbook().fileHashes.get(slot.id) ?? {},
                taken.fileHashes.get(slot.id) ?? {},
              )
              ? [slot.id]
              : []
          }),
        )
        const isKept = (block: BlockId) => kept.has(block)

        reloading = true
        const stopping = yield* update((emit) => {
          for (const slot of runbook().slots) {
            if (isKept(slot.id)) continue
            const ran = outputsOfRun(runAt(slot.index)) !== undefined
            if (ran || (!still.has(slot.id) && records.get(slot.index)?.published !== undefined))
              emit({ _tag: "OutputsWithdrawn", block: slot.id })
          }
          const formsChanged: Slot[] = []
          const beforeOf = (slot: Slot | undefined): Before => {
            const was = slot === undefined ? undefined : before.get(slot.id)
            const had = was === undefined ? undefined : records.get(was.index)
            if (slot === undefined || was === undefined || had === undefined) return NEW
            return {
              _tag: isKept(slot.id) ? "Kept" : "StartsOver",
              record: had,
              stays: was.index === slot.index,
            }
          }
          const unnamed = new Map(
            runbook().document.blocks.flatMap((node) => {
              const had = records.get(node.index)
              const asked = had?.viewData?.asked
              return node.id === undefined && had?.viewData !== undefined && asked !== undefined
                ? [
                    [
                      node.index,
                      { shown: had.viewData.shown, asked, started: had.viewDataStarted },
                    ] as const,
                  ]
                : []
            }),
          )
          const nextRecords = taken.document.blocks.map((node) => {
            const slot = taken.slotAt.get(node.index)
            const was = beforeOf(slot)
            const made = reloadedRecord(
              was,
              forms.get(node.index),
              ifClass(node, "form") !== undefined && node.nestedIn === undefined,
            )
            const held = was._tag === "New" ? undefined : was.record.form?.now
            if (slot !== undefined && made.form !== undefined && made.form.now !== held)
              formsChanged.push(slot)
            return [node.index, made] as const
          })
          withdrawAtReload()
          documentCount += 1
          // While a person's Reload waits, the watcher's read can hold the save it was asked for.
          const takenFor = by === "watcher" && rereadsAsked > 0 ? "reread" : by
          for (const index of records.keys()) unkeep(index)
          records.clear()
          for (const [index, made] of nextRecords) records.set(index, made)
          saving.startOver(removed)
          trustAfterReload(takenFor, hashChanged, next.document.hash)
          const stopped = credentials.reload(taken.credentialSlots, kept)
          store.useBlocks(taken.credentialSlots.map((slot) => slot.id))
          setRunbook(taken)
          for (const named of disk.keys()) if (!runbook().files.has(named)) disk.delete(named)
          const hash = runbook().document.hash.combined
          emit({ _tag: "DocumentChanged", hash })
          emit({ _tag: "TrustChanged", trust: trustState() })
          for (const slot of formsChanged) {
            const form = formNowAt(slot.index)
            if (form !== undefined)
              logFields(slot, fieldViews(form, formSourcesOf(slot.index)), emit)
          }
          refreshOnDisk(emit)
          for (const node of runbook().document.blocks) {
            const was = node.id === undefined ? unnamed.get(node.index) : undefined
            const now = was === undefined ? undefined : viewDataAskOf(node)
            if (was === undefined || now === undefined || now === "rendering") continue
            if (now._tag !== "Ask" || now.key !== was.asked.key) continue
            const blockRecord = recordAt(node.index)
            blockRecord.viewData = { shown: was.shown, asked: was.asked }
            if (was.started !== undefined) blockRecord.viewDataStarted = was.started
          }
          return stopped
        })
        yield* stopping
        reloading = false
        yield* update(() => undefined)
        yield* PubSub.publish(changed, undefined)
        tally.reloaded({
          blocks: runbook().document.blocks.length,
          before: sizesBefore,
          stores: storeSizes(),
        })
        return { _tag: "Reloaded" } as const
      }),
    )

  const askedByPerson = <E>(
    reread: Effect.Effect<RunbookReload, E>,
  ): Effect.Effect<RunbookReload, E> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        rereadsAsked += 1
        return documentsTaken()
      }),
      (takenWhenAsked) =>
        Effect.map(reread, (answer) =>
          answer._tag === "Unchanged" && documentsTaken() > takenWhenAsked
            ? ({ _tag: "Reloaded" } as const)
            : answer,
        ),
      () => Effect.sync(() => (rereadsAsked -= 1)),
    )

  return { documentsTaken, isReloading, takeDocument, askedByPerson }
}
