/**
 * Reading a run's plan folder (`$RUNBOOK_PLAN_DIR`) into a plan summary,
 * through the FileSystem service. Ported from today's
 * src/domain/exec/planDir.ts, with bounds on the folder as a whole: a
 * script writes what it likes there, and the engine reads it as the run
 * ends.
 */
import { Effect, Option, Stream } from "effect"
import { FileSystem, type FileSystemShape, type WalkEntry } from "../../services/FileSystem.ts"
import { jsonListOf } from "./jsonList.ts"
import { unreadablePlanText } from "./jsonLimits.ts"
import {
  emptyCounts,
  HELD_PLAN_CHARS,
  mergingFileSummaries,
  NOT_JSON,
  type PlanDirFile,
  type PlanSummary,
  summarizeFile,
} from "./summary.ts"

const MiB = 1024 * 1024

const COUNT = new Intl.NumberFormat("en-US")

/**
 * What reading a plan folder reads at most. OpenTofu writes a plan of
 * 2,500 resources of 60 attributes each in 50 MB, which Node parses in
 * about 60 ms, its heap growing about twice the file's size.
 */
const READ_LIMITS = {
  /** One file's bytes. A file over it is a unit with an error, unread. */
  fileBytes: 64 * MiB,
  /** The JSON files read. */
  files: 1_000,
  /** The entries walked: files and folders, JSON or not. */
  entries: 10_000,
  /** The bytes read in all. A file that would pass it is left unread. */
  totalBytes: 256 * MiB,
} as const

const isJsonFile = (entry: WalkEntry): boolean =>
  entry.isFile && entry.relativePath.toLowerCase().endsWith(".json")

/** `text`'s JSON, or why it isn't read: too large to parse (jsonLimits.ts), or not JSON. */
const parsed = (text: string): Effect.Effect<PlanDirFile["content"]> => {
  const unreadable = unreadablePlanText(text)
  if (unreadable !== undefined) return Effect.succeed({ error: unreadable })
  // A list is a run report or nothing a plan is, and may be millions of items: it is parsed a chunk at a time.
  const list = jsonListOf(text)
  if (list !== undefined)
    return Effect.succeed(list._tag === "Items" ? { items: list.items } : { error: NOT_JSON })
  return Effect.try(() => ({ json: JSON.parse(text) as unknown })).pipe(
    Effect.orElseSucceed(() => ({ error: NOT_JSON })),
  )
}

/** A plan file's JSON, or why it couldn't be read: no more of it than the walk saw. */
const readJson = (fs: FileSystemShape, entry: WalkEntry): Effect.Effect<PlanDirFile["content"]> =>
  fs.readFileUpTo(entry.path, entry.size).pipe(
    Effect.flatMap(({ text, truncated }) =>
      truncated ? Effect.succeed({ error: "The file grew while Runbooks read it." }) : parsed(text),
    ),
    Effect.orElseSucceed(() => ({ error: "The file couldn't be read." })),
  )

/**
 * The summary of the plans and run report a script wrote to `dir`, or none
 * when it wrote neither. A file that can't be read or parsed shows as a
 * unit with an error, and a folder that can't be walked gives none. A
 * link is not followed: the walk lists it as neither a file nor a folder.
 * Past a bound in READ_LIMITS it reads no more, and the summary says some
 * was left unread (`unread`). Each file is summarized as it is read, and
 * its parse dropped, so the folder holds one file's parse at a time, and
 * the units it holds are cut to `HELD_PLAN_CHARS` as they come.
 */
export const readPlanDir = (
  dir: string,
): Effect.Effect<Option.Option<PlanSummary>, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const entries = yield* Stream.runCollect(
      fs.walk(dir).pipe(Stream.take(READ_LIMITS.entries + 1)),
    )
    let unread = entries.length > READ_LIMITS.entries
    const merge = mergingFileSummaries(HELD_PLAN_CHARS)
    let files = 0
    let totalBytes = 0
    for (const entry of entries.slice(0, READ_LIMITS.entries)) {
      if (!isJsonFile(entry)) continue
      if (files === READ_LIMITS.files) {
        unread = true
        break
      }
      const relativePath = entry.relativePath.split("\\").join("/")
      if (entry.size > READ_LIMITS.fileBytes) {
        files++
        merge.add(
          summarizeFile({
            relativePath,
            content: {
              error: `The plan file is ${COUNT.format(entry.size)} bytes, more than the ${COUNT.format(READ_LIMITS.fileBytes)} (${READ_LIMITS.fileBytes / MiB} MiB) Runbooks reads.`,
            },
          }),
        )
        continue
      }
      if (totalBytes + entry.size > READ_LIMITS.totalBytes) {
        unread = true
        continue
      }
      totalBytes += entry.size
      files++
      merge.add(summarizeFile({ relativePath, content: yield* readJson(fs, entry) }))
    }
    const summary = merge.finish()
    if (summary === null) {
      return unread
        ? Option.some<PlanSummary>({ units: [], totals: emptyCounts(), unread: true })
        : Option.none()
    }
    return Option.some(unread ? { ...summary, unread: true as const } : summary)
  }).pipe(Effect.orElseSucceed(() => Option.none()))
