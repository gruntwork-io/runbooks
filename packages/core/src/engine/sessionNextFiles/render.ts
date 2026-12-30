import { Clock, Effect, Exit, Option, Result, Scope } from "effect"
import type { BlockNode } from "../../document/document.ts"
import {
  cutIn,
  newNextFilesVersion,
  NOTHING_KEPT,
  outputOf,
  ownedIn,
  renderFailure,
  renderKey,
  wasCut,
} from "../nextFiles.ts"
import { repositoryPathOf } from "../nodeReads.ts"
import { LIMITS } from "../protocol.ts"
import type { RunRoots } from "../roots.ts"
import type { KeptRender, NextFilesRequest } from "../session.ts"
import type { NextFilesHost } from "../sessionNextFiles.ts"
import type { Accepting } from "./autoAccept.ts"
import type { NextFilesFacts } from "./facts.ts"
import type { KeptRenders } from "./kept.ts"

interface NextRendersHost
  extends
    Pick<NextFilesHost, "options" | "rendersFolder" | "scope" | "closing" | "runbook">,
    Pick<NextFilesHost, "records" | "recordAt" | "runAt" | "trustedRunner" | "instructionMode">,
    Pick<NextFilesHost, "update" | "readsAny" | "movedPlaces" | "nextRenders">,
    Pick<NextFilesHost, "inOnePass" | "hiddenAt" | "stillRendering" | "notReady">,
    Pick<NextFilesHost, "repositoryFor" | "readsFor" | "sensitiveNameRefusal">,
    Pick<NextFilesHost, "wroteAt" | "turnSeed">,
    Pick<NextFilesFacts, "rendersOutput">,
    Pick<KeptRenders, "unkeep" | "settleReadsChanged" | "settleRead">,
    Pick<Accepting, "autoAccept"> {}

export interface NextRenders {
  readonly nextFilesToRender: () => ReadonlyArray<number>
  readonly renderNextFilesFor: (index: number) => Effect.Effect<void>
}

export const makeNextRenders = (host: NextRendersHost): NextRenders => {
  const { roots } = host.options
  const { rendersFolder, scope, closing, runbook, records, recordAt, runAt } = host
  const { trustedRunner, instructionMode, update, readsAny, movedPlaces, nextRenders } = host
  const { inOnePass, hiddenAt, stillRendering, notReady, repositoryFor, readsFor } = host
  const { sensitiveNameRefusal, wroteAt, turnSeed, rendersOutput } = host
  const { unkeep, settleReadsChanged, settleRead, autoAccept } = host

  const nextFilesRequestOf = (node: BlockNode): NextFilesRequest | "rendering" | undefined => {
    const slot = runbook().slotAt.get(node.index)
    if (slot === undefined || !rendersOutput(node)) return undefined
    const task = Option.getOrUndefined(slot.runnable)?.node
    const run = runAt(node.index)
    const wrote = wroteAt(node.index)
    if (task === undefined || wrote === undefined || run?.state._tag === "Running") return undefined
    if (notReady(slot) !== undefined || hiddenAt(node.index)) return undefined
    if (stillRendering(slot) !== undefined) return "rendering"
    const reads = readsFor(slot)
    const at: RunRoots = { roots, repository: repositoryFor(slot) }
    const named = task.block.paths?.(task.props, reads.values) ?? {}
    const key = renderKey({
      block: `${node.tag}#${node.id ?? node.index}`,
      props: task.props,
      reads,
      paths: named,
      repository: Option.getOrUndefined(at.repository),
      run: wrote.run,
    })
    return { key, block: task.block, props: task.props, reads, at, named, written: wrote.written }
  }

  const nextFilesToRender = (): ReadonlyArray<number> =>
    inOnePass(() => {
      const asking = runbook().document.blocks.flatMap((node) => {
        const blockRecord = recordAt(node.index)
        const now = nextFilesRequestOf(node)
        if (now === undefined || now === "rendering") {
          unkeep(node.index)
          blockRecord.nextFiles =
            now === undefined || instructionMode()
              ? undefined
              : { asked: undefined, shown: { _tag: "Rendering" }, kept: undefined }
          return []
        }
        if (now.key === blockRecord.nextFiles?.asked?.key && !readsAny(node.index, movedPlaces))
          return []
        unkeep(node.index)
        if (instructionMode()) {
          blockRecord.nextFiles = undefined
          return []
        }
        blockRecord.nextFiles = { asked: now, shown: { _tag: "Rendering" }, kept: undefined }
        return [node.index]
      })
      const idle = closing()
        ? []
        : Array.from(nextRenders, ([index]) => index).filter(
            (index) => records.get(index)?.nextFiles?.asked === undefined,
          )
      return [...asking, ...idle]
    })

  const renderNextFilesFor = (index: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const { asked, kept } = records.get(index)?.nextFiles ?? {}
      const runner = trustedRunner()
      if (asked === undefined || runner === undefined) return Effect.void
      if (kept !== undefined)
        return Effect.asVoid(Effect.forkIn(autoAccept(index, kept.version), scope))
      return Effect.gen(function* () {
        const last = records.get(index)?.nextFilesStarted
        const wait =
          last === undefined
            ? 0
            : last + LIMITS.viewDataEveryMillis - (yield* Clock.currentTimeMillis)
        if (wait > 0) yield* Effect.sleep(wait)
        const starting = records.get(index)
        if (starting !== undefined) starting.nextFilesStarted = yield* Clock.currentTimeMillis
        const held = yield* Scope.fork(scope)
        let taken = false
        yield* Effect.gen(function* () {
          const read = yield* Effect.result(
            Effect.gen(function* () {
              const slot = runbook().slotAt.get(index)
              const refused =
                slot === undefined
                  ? undefined
                  : sensitiveNameRefusal(slot, asked.block, asked.props, asked.reads)
              if (refused !== undefined) return yield* refused
              const folder = yield* Scope.provide(runner.makeRenderFolder(rendersFolder), held)
              const paths = yield* runner.resolve(
                asked.at,
                asked.named,
                repositoryPathOf(asked.block),
              )
              const output = yield* outputOf(paths)
              yield* runner.renderOutput(asked.block, asked.props, asked.reads, folder)
              const owned = ownedIn(asked.written, output)
              const files = yield* runner.readNextFiles(
                folder,
                output,
                owned,
                wasCut(asked.written, output),
              )
              return { folder, output, owned, ...cutIn(asked.written, output), read: files }
            }),
          )
          yield* update(() => {
            const now = records.get(index)?.nextFiles
            if (now?.asked !== asked) return
            if (Result.isFailure(read)) {
              settleReadsChanged(index, undefined)
              now.shown = { _tag: "Failed", message: renderFailure(read.failure) }
              return
            }
            const version = newNextFilesVersion()
            const render: KeptRender = { key: asked.key, version, scope: held, ...read.success }
            turnSeed(index, asked.written, {
              output: read.success.output,
              files: read.success.owned,
              kept: NOTHING_KEPT,
              ...cutIn(asked.written, read.success.output),
            })
            settleRead(index, render)
            now.kept = render
            now.shown = { _tag: "Rendered", version }
            taken = true
          })
        }).pipe(Effect.onExit(() => (taken ? Effect.void : Scope.close(held, Exit.void))))
        const shown = records.get(index)?.nextFiles?.shown
        if (taken && shown?._tag === "Rendered")
          yield* Effect.forkIn(autoAccept(index, shown.version), scope)
      })
    })

  return { nextFilesToRender, renderNextFilesFor }
}
