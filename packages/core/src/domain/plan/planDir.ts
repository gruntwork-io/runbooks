import { Effect, Option, Stream } from "effect"
import { LIMITS } from "../../engine/protocol.ts"
import { FileSystem, type FileSystemShape, type WalkEntry } from "../../services/FileSystem.ts"
import { jsonListOf } from "./jsonList.ts"
import { unreadablePlanText } from "./jsonLimits.ts"
import {
  emptyCounts,
  mergingFileSummaries,
  NOT_JSON,
  type PlanDirFile,
  type PlanSummary,
  summarizeFile,
} from "./summary.ts"

const MiB = 1024 * 1024

export const HELD_PLAN_CHARS = 4 * LIMITS.maxPlanChars

const COUNT = new Intl.NumberFormat("en-US")

const READ_LIMITS = {
  fileBytes: 64 * MiB,
  files: 1_000,
  entries: 10_000,
  totalBytes: 256 * MiB,
} as const

const isJsonFile = (entry: WalkEntry): boolean =>
  entry.isFile && entry.relativePath.toLowerCase().endsWith(".json")

const parsed = (text: string): Effect.Effect<PlanDirFile["content"]> => {
  const unreadable = unreadablePlanText(text)
  if (unreadable !== undefined) return Effect.succeed({ error: unreadable })
  const list = jsonListOf(text)
  if (list !== undefined)
    return Effect.succeed(list._tag === "Items" ? { items: list.items } : { error: NOT_JSON })
  return Effect.try(() => ({ json: JSON.parse(text) as unknown })).pipe(
    Effect.orElseSucceed(() => ({ error: NOT_JSON })),
  )
}

const readJson = (fs: FileSystemShape, entry: WalkEntry): Effect.Effect<PlanDirFile["content"]> =>
  fs.readFileUpTo(entry.path, entry.size).pipe(
    Effect.flatMap(({ text, truncated }) =>
      truncated ? Effect.succeed({ error: "The file grew while Runbooks read it." }) : parsed(text),
    ),
    Effect.orElseSucceed(() => ({ error: "The file couldn't be read." })),
  )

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
