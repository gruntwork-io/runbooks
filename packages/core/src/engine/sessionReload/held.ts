import type { BlockId } from "@runbooks/blocks-core/contract"
import type { ContentHash } from "../../document/contentHash.ts"
import { runbookHash } from "../../document/parse.ts"
import type { EngineEvent, ReloadHeld, RunbookOnDisk, SessionView, Unwatched } from "../protocol.ts"
import type {
  ParsedRunbook,
  ReloadBy,
  ReloadFilesFrom,
  RunbookRead,
  RunbookSeen,
} from "../session.ts"
import type { ReloadHost } from "../sessionReload.ts"

type ReloadHold =
  | {
      readonly _tag: "Refused"
      readonly why: Exclude<ReloadHeld, { readonly _tag: "Running" }>
      readonly files: ReloadFilesFrom
      readonly by: ReloadBy
      readonly refusedHash: ContentHash | undefined
    }
  | {
      readonly _tag: "Waiting"
      readonly read: ParsedRunbook
      readonly files: ReloadFilesFrom
      readonly by: ReloadBy
    }

export interface HeldReload {
  readonly runningIds: () => ReadonlyArray<BlockId>
  readonly heldChanges: () => ReadonlyArray<EngineEvent>
  readonly reloadHoldNow: () => ReloadHold | undefined
  readonly setReloadHold: (hold: ReloadHold | undefined) => void
  readonly refusedAsMissing: () => boolean
  readonly refusedFiles: () => ReadonlyArray<string>
  readonly dropRefusalsIn: (files: ReadonlySet<string>) => void
  readonly refusedUnread: () => boolean
  readonly see: (seen: RunbookSeen) => void
  readonly isGone: () => boolean
  readonly lastReadNow: () => string | undefined
  readonly noteRead: (read: RunbookRead) => void
  readonly noteUnwatched: (message: string, of: "runbook" | "rest") => void
  readonly runbookOnDiskChanges: () => ReadonlyArray<EngineEvent>
  readonly reloadView: () => Pick<
    SessionView,
    "reloadHeld" | "reloadsOnSave" | "runbookOnDisk" | "unwatched"
  >
}

const sameHeld = (a: ReloadHeld | undefined, b: ReloadHeld | undefined): boolean => {
  if (a?._tag === "Running" && b?._tag === "Running") return a.blocks.join() === b.blocks.join()
  if (a?._tag === "Unreadable" && b?._tag === "Unreadable") return a.message === b.message
  return a === b
}

export const makeHeldReload = (
  host: Pick<ReloadHost, "options" | "runbook" | "inOnePass" | "statusOf">,
): HeldReload => {
  const { options, runbook, inOnePass, statusOf } = host

  let lastRead: string | undefined = runbook().source
  let lastReloadFoundNone = false
  /** Undefined while nothing watches the runbook. */
  let runbookSeen: RunbookSeen | undefined
  let runbookOnDiskShown: RunbookOnDisk | undefined
  let reloadHold: ReloadHold | undefined
  let heldShown: ReloadHeld | undefined
  let unwatched: Unwatched | undefined

  const runningIds = (): ReadonlyArray<BlockId> =>
    inOnePass(() =>
      runbook()
        .slots.filter((slot) => statusOf(slot)?._tag === "Running")
        .map((slot) => slot.id),
    )

  const heldNow = (): ReloadHeld | undefined => {
    if (reloadHold === undefined) return undefined
    if (reloadHold._tag === "Refused") return reloadHold.why
    const [first, ...rest] = runningIds()
    return first === undefined ? heldShown : { _tag: "Running", blocks: [first, ...rest] }
  }

  const heldChanges = (): ReadonlyArray<EngineEvent> => {
    const now = heldNow()
    if (sameHeld(now, heldShown)) return []
    heldShown = now
    return [
      now === undefined ? { _tag: "ReloadHeldChanged" } : { _tag: "ReloadHeldChanged", held: now },
    ]
  }

  const reloadHoldNow = () => reloadHold

  const setReloadHold = (next: ReloadHold | undefined) => {
    reloadHold = next
  }

  const refusedAsMissing = () => lastReloadFoundNone && reloadHold?._tag === "Refused"

  const refusedFiles = (): ReadonlyArray<string> =>
    reloadHold?._tag === "Refused" && reloadHold.why._tag === "Invalid"
      ? reloadHold.why.errors
          .map(({ location }) => location.file)
          .filter((file) => file !== runbook().document.file)
      : []

  const dropRefusalsIn = (files: ReadonlySet<string>) => {
    if (reloadHold?._tag !== "Refused" || reloadHold.why._tag !== "Invalid") return
    const { errors } = reloadHold.why
    const [first, ...rest] = errors.filter((error) => !files.has(error.location.file))
    reloadHold =
      first === undefined
        ? undefined
        : { ...reloadHold, why: { ...reloadHold.why, errors: [first, ...rest] } }
  }

  const refusedUnread = () =>
    reloadHold?._tag === "Refused" && reloadHold.why._tag === "Unreadable" && !lastReloadFoundNone

  const isAsHeld = (seen: RunbookSeen) =>
    seen._tag === "Text" && !seen.cut && seen.hash === runbook().document.hash.runbook

  const see = (seen: RunbookSeen) => {
    if (seen._tag !== "There" || runbookSeen?._tag !== "Text") runbookSeen = seen
    if (options.reloadsOnSave || reloadHold?._tag !== "Refused") return
    const putBack = isAsHeld(seen) && reloadHold.refusedHash !== runbook().document.hash.runbook
    const readable = reloadHold.why._tag === "Unreadable" && seen._tag === "Text"
    if (refusedAsMissing() ? seen._tag !== "Gone" : putBack || readable) reloadHold = undefined
  }

  const isGone = () => runbookSeen?._tag === "Gone"

  const lastReadNow = () => lastRead

  const noteRead = ({ text, missing }: RunbookRead) => {
    lastRead = text
    lastReloadFoundNone = missing === true
    if (runbookSeen !== undefined && missing !== true)
      see(
        text === undefined
          ? { _tag: "There" }
          : { _tag: "Text", hash: runbookHash(text), cut: false },
      )
  }

  const noteUnwatched = (message: string, of: "runbook" | "rest") => {
    if (of === "runbook") runbookSeen = undefined
    unwatched = { message }
  }

  const runbookOnDiskNow = (): RunbookOnDisk | undefined => {
    if (runbookSeen?._tag === "Gone") return { _tag: "Gone", path: runbook().document.file }
    if (runbookSeen?._tag !== "Text" || options.reloadsOnSave) return undefined
    return isAsHeld(runbookSeen) ? undefined : { _tag: "Changed", hash: runbookSeen.hash }
  }

  const runbookOnDiskChanges = (): ReadonlyArray<EngineEvent> => {
    const now = runbookOnDiskNow()
    if (JSON.stringify(now) === JSON.stringify(runbookOnDiskShown)) return []
    runbookOnDiskShown = now
    return [{ _tag: "RunbookOnDiskChanged", ...(now === undefined ? {} : { runbookOnDisk: now }) }]
  }

  const reloadView = () => ({
    ...(heldShown === undefined ? {} : { reloadHeld: heldShown }),
    ...(options.reloadsOnSave ? { reloadsOnSave: true as const } : {}),
    ...(runbookOnDiskShown === undefined ? {} : { runbookOnDisk: runbookOnDiskShown }),
    ...(unwatched === undefined ? {} : { unwatched }),
  })

  return {
    runningIds,
    heldChanges,
    reloadHoldNow,
    setReloadHold,
    refusedAsMissing,
    refusedFiles,
    dropRefusalsIn,
    refusedUnread,
    see,
    isGone,
    lastReadNow,
    noteRead,
    noteUnwatched,
    runbookOnDiskChanges,
    reloadView,
  }
}
