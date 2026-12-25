import type { RunbookPath } from "@runbooks/blocks-core/contract"
import { Effect } from "effect"
import type { ParseResult } from "../../document/document.ts"
import type { FileFact, RunbookFolderRead } from "../../document/files.ts"
import { runbookHash, startParse } from "../../document/parse.ts"
import { bugInRunbooks } from "../../errors/bug.ts"
import type { UnknownSession } from "../protocol.ts"
import type {
  ParsedRunbook,
  ReloadBy,
  ReloadFilesFrom,
  RunbookRead,
  RunbookReload,
  Session,
} from "../session.ts"
import type { ReloadHost } from "../sessionReload.ts"
import type { HeldReload } from "./held.ts"
import type { NamedFiles } from "./namedFiles.ts"
import type { Taking } from "./take.ts"

interface RereadingHost
  extends
    Pick<ReloadHost, "options" | "lock" | "diskReads" | "closing" | "notClosing">,
    Pick<ReloadHost, "runbook" | "byId" | "recordAt" | "update">,
    NamedFiles,
    Omit<HeldReload, "heldChanges" | "runbookOnDiskChanges" | "reloadView">,
    Pick<Taking, "takeDocument" | "askedByPerson"> {}

export interface Rereading {
  readonly letThrough: Effect.Effect<void>
  readonly fromDisk: Session["fromDisk"]
  readonly reloadFiles: Session["reloadFiles"]
}

export const makeRereading = (host: RereadingHost): Rereading => {
  const { options, lock, diskReads, closing, notClosing, runbook, byId, recordAt, update } = host
  const { disk, pathsOf, filesNamedBy, refreshOnDisk, runningIds, takeDocument, askedByPerson } =
    host
  const { reloadHoldNow, setReloadHold, refusedAsMissing, refusedFiles, dropRefusalsIn } = host
  const { refusedUnread, see, isGone, lastReadNow, noteRead, noteUnwatched } = host
  const { registry, appVersion } = options

  const parseWith = (
    text: string,
    files: ReadonlyMap<RunbookPath, FileFact>,
    folder: RunbookFolderRead | undefined,
  ): ParseResult => {
    const started = startParse(text, registry, { file: runbook().document.file, appVersion })
    return started.finish(files, started.readsFolder ? folder : undefined)
  }

  const parseHeld = (
    text: string,
    files: ReadonlyMap<RunbookPath, FileFact>,
    folder: RunbookFolderRead | undefined,
  ): Effect.Effect<ParsedRunbook> => {
    const next = parseWith(text, files, folder)
    return next._tag === "Parsed"
      ? Effect.succeed(next)
      : bugInRunbooks(
          `the runbook parsed, but not with the files the session holds (${next.errors[0].message})`,
        )
  }

  const readThenTake = <A, B, E>(
    readDisk: Effect.Effect<A>,
    take: (read: A) => Effect.Effect<B, E>,
  ): Effect.Effect<B, E | UnknownSession> =>
    diskReads.withPermit(
      Effect.flatMap(Effect.andThen(notClosing, readDisk), (read) =>
        lock.withPermit(
          Effect.andThen(
            notClosing,
            Effect.suspend(() => take(read)),
          ),
        ),
      ),
    )

  const folderIfCopied = (folder: Effect.Effect<RunbookFolderRead>) =>
    Effect.suspend((): Effect.Effect<RunbookFolderRead | undefined> =>
      runbook().copy.read === undefined ? Effect.succeed(undefined) : folder,
    )

  const attempt = (
    read: RunbookRead["parsed"],
    filesNow: ReloadFilesFrom,
    byNow: ReloadBy,
  ): Effect.Effect<RunbookReload> =>
    Effect.gen(function* () {
      const held = reloadHoldNow()
      const files = held?.files === "read" ? "read" : filesNow
      const by = held?.by === "reread" ? "reread" : byNow
      const next =
        read._tag !== "Parsed" || files === "read"
          ? read
          : parseWith(
              read.source,
              new Map(
                Array.from(read.files, ([named, fact]) => [
                  named,
                  runbook().files.get(named) ?? fact,
                ]),
              ),
              runbook().copy.read ?? read.runbookFolder,
            )
      const text = lastReadNow()
      const refusedHash = text === undefined ? undefined : runbookHash(text)
      setReloadHold(
        next._tag === "Parsed" ? undefined : { _tag: "Refused", why: next, files, by, refusedHash },
      )
      if (next._tag !== "Parsed") {
        yield* update(() => undefined)
        return next
      }
      const taken = yield* takeDocument(next, by)
      if (taken._tag === "Running" && read._tag === "Parsed")
        setReloadHold({ _tag: "Waiting", read, files, by })
      yield* update((emit) => refreshOnDisk(emit))
      return taken
    })

  const letThrough = Effect.suspend(() =>
    reloadHoldNow()?._tag !== "Waiting" || runningIds().length > 0
      ? Effect.void
      : lock.withPermit(
          Effect.suspend(() => {
            const waiting = reloadHoldNow()
            return closing() || waiting?._tag !== "Waiting"
              ? Effect.void
              : Effect.asVoid(attempt(waiting.read, waiting.files, waiting.by))
          }),
        ),
  )

  const fromDisk: Session["fromDisk"] = {
    lastRead: lastReadNow,

    reload: (readDisk, files, by = "watcher") => {
      const reloaded = readThenTake(readDisk, (read) => {
        noteRead(read)
        const { parsed } = read
        if (parsed._tag === "Parsed")
          for (const [named, fact] of parsed.files)
            if (runbook().files.has(named)) disk.set(named, fact)
        return attempt(parsed, files, by)
      })
      return by === "reread" ? askedByPerson(reloaded) : reloaded
    },

    filesChanged: (readDisk) =>
      readThenTake(readDisk, (facts) =>
        update((emit) => {
          const read = new Set<RunbookPath>()
          for (const [named, fact] of facts) {
            if (!runbook().files.has(named)) continue
            disk.set(named, fact)
            read.add(named)
          }
          refreshOnDisk(emit, read)
        }),
      ),

    reloadFolder: (folder) =>
      readThenTake(folderIfCopied(folder), (read) =>
        read === undefined || runbook().copy.read === undefined
          ? Effect.void
          : Effect.gen(function* () {
              const waiting = reloadHoldNow()
              if (waiting?._tag === "Waiting")
                setReloadHold({
                  ...waiting,
                  read: yield* parseHeld(waiting.read.source, waiting.read.files, read),
                })
              yield* takeDocument(
                yield* parseHeld(runbook().source, new Map(runbook().files), read),
                "watcher",
              )
            }),
      ),

    runbookSeen: (look) =>
      readThenTake(look, (seen) => (seen === undefined ? Effect.void : update(() => see(seen)))),

    isGone,

    refusedAsMissing,

    refusedFiles,

    refusedUnread,

    unwatched: (message, of) =>
      lock.withPermit(
        Effect.andThen(
          notClosing,
          update((emit) => {
            noteUnwatched(message, of)
            emit({ _tag: "Unwatched", message })
          }),
        ),
      ),
  }

  const reloadFiles: Session["reloadFiles"] = (block, hash, folder) =>
    readThenTake(folderIfCopied(folder), (read) =>
      Effect.gen(function* () {
        const slot = yield* byId(block)
        if (recordAt(slot.index).onDisk?.hash !== hash) return { _tag: "NotShown" } as const
        const files = new Map(runbook().files)
        for (const named of pathsOf(slot)) {
          const fact = disk.get(named)
          if (fact !== undefined) files.set(named, fact)
        }
        const next = parseWith(runbook().source, files, read ?? runbook().copy.read)
        if (next._tag === "Invalid") return { _tag: "Invalid", errors: next.errors } as const
        const mended = filesNamedBy(slot)
        const taken = yield* takeDocument(next, "person")
        if (taken._tag === "Reloaded" && !options.reloadsOnSave)
          yield* update(() => dropRefusalsIn(mended))
        return taken._tag === "Unchanged" ? ({ _tag: "NotShown" } as const) : taken
      }),
    )

  return { letThrough, fromDisk, reloadFiles }
}
