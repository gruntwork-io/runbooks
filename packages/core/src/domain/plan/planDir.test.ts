/**
 * readPlanDir: what a script left in `$RUNBOOK_PLAN_DIR`, read through the
 * FileSystem service into a summary. Today's src/domain/exec/planDir.test.ts,
 * on the in-memory file system, with the sizes a walk reports stood in
 * where a real file that big would be: and the bounds of a whole folder,
 * which today's has none of.
 */
import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Stream } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { FileReadError } from "../../errors/index.ts"
import { FileSystem, type FileSystemShape, type WalkEntry } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { readPlanDir } from "./planDir.ts"
import { summarizePlanDir, type PlanSummary, type PlanUnit } from "./summary.ts"

const MiB = 1024 * 1024
const DIR = "/run/plans"

const FIXTURES = join(import.meta.dirname, "../../../../../testdata/test-fixtures/terragrunt-plans")
const FIXTURE_FILES = [
  "report.json",
  "subscriptions/dev/tfplan.json",
  "subscriptions/prod/tfplan.json",
  "subscriptions/staging/tfplan.json",
]
const fixtures = (): Record<string, string> =>
  Object.fromEntries(
    FIXTURE_FILES.map((file) => [`${DIR}/${file}`, readFileSync(join(FIXTURES, file), "utf8")]),
  )

const PLAN = JSON.stringify({ format_version: "1.2", resource_changes: [] })

const read = (fs: FileSystemShape): Promise<Option.Option<PlanSummary>> =>
  Effect.runPromise(readPlanDir(DIR).pipe(Effect.provide(Layer.succeed(FileSystem, fs))))

const readSome = async (fs: FileSystemShape): Promise<PlanSummary> =>
  Option.getOrThrow(await read(fs))

const unitIn = (summary: PlanSummary, name: string): PlanUnit => {
  const unit = summary.units.find((u) => u.name === name)
  if (unit === undefined) throw new Error(`no unit ${name}`)
  return unit
}

/** A walk of the files given, each at the size given, in order. */
const walkOf = (files: ReadonlyArray<readonly [string, number]>) =>
  Stream.fromIterable(
    files.map(([relativePath, size]): WalkEntry => ({
      path: `${DIR}/${relativePath}`,
      relativePath,
      isFile: true,
      isDirectory: false,
      size,
    })),
  )

/** A file system that walks `files` at the sizes given, and reads a small plan from each, counting the reads. */
function sized(files: ReadonlyArray<readonly [string, number]>) {
  const reads: Array<{ path: string; maxBytes: number }> = []
  const fs: FileSystemShape = {
    ...testFileSystem(),
    walk: () => walkOf(files),
    readFileUpTo: (path, maxBytes) =>
      Effect.sync(() => {
        reads.push({ path, maxBytes })
        return { text: PLAN, truncated: false }
      }),
  }
  return { fs, reads }
}

describe("readPlanDir", () => {
  it("summarizes the plans and run report in the folder, as summarizePlanDir does", async () => {
    const expected = summarizePlanDir(
      FIXTURE_FILES.map((relativePath) => ({
        relativePath,
        content: { json: JSON.parse(readFileSync(join(FIXTURES, relativePath), "utf8")) },
      })),
    )
    if (expected === null) throw new Error("the fixtures have no plan")
    expect(await readSome(testFileSystem(fixtures()))).toEqual(expected)
  })

  it("reads only .json files, whatever the case of the extension", async () => {
    const summary = await readSome(
      testFileSystem({
        ...fixtures(),
        [`${DIR}/live/upper/TFPLAN.JSON`]: PLAN,
        [`${DIR}/live/notes/notes.txt`]: "not a plan",
        [`${DIR}/live/plan/tfplan.binary`]: "\u0000\u0001",
      }),
    )
    expect(summary.units.map((u) => u.name).sort()).toEqual([
      "live/upper",
      "subscriptions/dev",
      "subscriptions/prod",
      "subscriptions/staging",
    ])
    expect(summary.units.every((u) => u.error === undefined)).toBe(true)
  })

  it("shows a file that isn't valid JSON as a unit with an error", async () => {
    const summary = await readSome(testFileSystem({ [`${DIR}/live/broken/tfplan.json`]: "{ nope" }))
    const broken = unitIn(summary, "live/broken")
    expect(broken).toMatchObject({ planned: false, error: "The file isn't valid JSON." })
    expect(broken.resources).toEqual([])
  })

  it("reads a run report that is a list, as it reads one that is an object's", async () => {
    const report = [
      { Name: "live/a", Result: "failed", Reason: "why" },
      { Name: "live/b", Result: "succeeded" },
    ]
    const summary = await readSome(
      testFileSystem({
        [`${DIR}/report.json`]: JSON.stringify(report),
        [`${DIR}/live/a/tfplan.json`]: PLAN,
      }),
    )
    expect(summary.units.map((u) => [u.name, u.planned, u.result, u.reason])).toEqual([
      ["live/a", true, "failed", "why"],
      ["live/b", false, "succeeded", undefined],
    ])
  })

  it("shows a list that isn't JSON as a unit with an error, whether its brackets or one of its items are wrong", async () => {
    const summary = await readSome(
      testFileSystem({
        [`${DIR}/open.json`]: '[{"Name":"a","Result":"failed"},',
        [`${DIR}/item.json`]: '[{"Name":"a","Result":"failed"},{"Name":}]',
        [`${DIR}/comma.json`]: '[{"Name":"a","Result":"failed"},]',
      }),
    )
    expect(summary.units.map((u) => [u.name, u.planned, u.error])).toEqual([
      ["comma", false, "The file isn't valid JSON."],
      ["item", false, "The file isn't valid JSON."],
      ["open", false, "The file isn't valid JSON."],
    ])
  })

  it("shows a list that isn't a run report as a unit with an error where it is corrupt past its first chunk", async () => {
    const entry = '{"Name":"a","Result":"failed"}'
    const summary = await readSome(
      testFileSystem({
        // Numbers for 200 KB, and then two with no comma between.
        [`${DIR}/numbers.json`]: `[${"0,".repeat(100_000)}1 2]`,
        // Not an entry first, then an entry cut short past the first chunk.
        [`${DIR}/entries.json`]: `[1,${`${entry},`.repeat(5_000)}{"Name":"x" "Result":"failed"}]`,
        // The same lists, whole.
        [`${DIR}/whole.json`]: `[${"0,".repeat(100_000)}0]`,
      }),
    )
    expect(summary.units.map((u) => [u.name, u.planned, u.error])).toEqual([
      ["entries", false, "The file isn't valid JSON."],
      ["numbers", false, "The file isn't valid JSON."],
    ])
  })

  it("leaves out a list that isn't a run report, however long", async () => {
    const files = {
      [`${DIR}/numbers.json`]: `[${"0,".repeat(100_000)}0]`,
      [`${DIR}/mixed.json`]: '[{"Name":"a","Result":"failed"},1]',
      [`${DIR}/empty.json`]: "[]",
    }
    expect(Option.isNone(await read(testFileSystem(files)))).toBe(true)
  })

  it("doesn't read a file over the size limit, and says how many bytes it is, and the limit in bytes", async () => {
    const { fs, reads } = sized([
      ["live/huge/tfplan.json", 65 * MiB],
      ["live/more/tfplan.json", 200 * MiB],
    ])
    const summary = await readSome(fs)
    expect(unitIn(summary, "live/huge")).toMatchObject({
      planned: false,
      error: "The plan file is 68,157,440 bytes, more than the 67,108,864 (64 MiB) Runbooks reads.",
    })
    expect(unitIn(summary, "live/more").error).toBe(
      "The plan file is 209,715,200 bytes, more than the 67,108,864 (64 MiB) Runbooks reads.",
    )
    expect(reads).toEqual([])
  })

  it("says a file one byte over the size limit is that many bytes, not 64 MiB or 65", async () => {
    const { fs } = sized([["live/edge/tfplan.json", 64 * MiB + 1]])
    expect(unitIn(await readSome(fs), "live/edge").error).toBe(
      "The plan file is 67,108,865 bytes, more than the 67,108,864 (64 MiB) Runbooks reads.",
    )
  })

  it("reads a file exactly at the size limit, and no more of it than the walk saw", async () => {
    const { fs, reads } = sized([
      ["live/edge/tfplan.json", 64 * MiB],
      ["live/small/tfplan.json", PLAN.length],
    ])
    const summary = await readSome(fs)
    expect(unitIn(summary, "live/edge")).toMatchObject({ planned: true })
    expect(unitIn(summary, "live/edge").error).toBeUndefined()
    expect(reads.map((r) => r.maxBytes)).toEqual([64 * MiB, PLAN.length])
  })

  it("shows a file that grew past what the walk saw as a unit with an error", async () => {
    const fs: FileSystemShape = {
      ...testFileSystem(),
      walk: () => walkOf([["live/growing/tfplan.json", 10]]),
      readFileUpTo: () => Effect.succeed({ text: PLAN.slice(0, 10), truncated: true }),
    }
    expect(unitIn(await readSome(fs), "live/growing")).toMatchObject({
      planned: false,
      error: "The file grew while Runbooks read it.",
    })
  })

  it("shows a file it can't read as a unit with an error", async () => {
    const files = { ...fixtures(), [`${DIR}/live/locked/tfplan.json`]: "{}" }
    const base = testFileSystem(files)
    const fs: FileSystemShape = {
      ...base,
      readFileUpTo: (path, maxBytes) =>
        path.endsWith("/locked/tfplan.json")
          ? Effect.fail(new FileReadError({ path, cause: "permission denied" }))
          : base.readFileUpTo(path, maxBytes),
    }
    expect(unitIn(await readSome(fs), "live/locked")).toMatchObject({
      planned: false,
      error: "The file couldn't be read.",
    })
  })

  it("doesn't follow a link", async () => {
    const summary = await read(
      testFileSystem({ "/elsewhere/tfplan.json": PLAN }, [DIR], {
        [`${DIR}/linked.json`]: "/elsewhere/tfplan.json",
      }),
    )
    expect(Option.isNone(summary)).toBe(true)
  })

  it("gives none for a folder the script wrote nothing to", async () => {
    expect(Option.isNone(await read(testFileSystem({}, [DIR])))).toBe(true)
  })

  it("gives none for a folder that isn't there", async () => {
    expect(Option.isNone(await read(testFileSystem()))).toBe(true)
  })
})

describe("readPlanDir's bounds on a folder", () => {
  const plans = (count: number, size = PLAN.length) =>
    Array.from(
      { length: count },
      (_, i) => [`u${String(i).padStart(4, "0")}/tfplan.json`, size] as const,
    )

  it("reads 1,000 files at most, and says it stopped", async () => {
    const { fs, reads } = sized(plans(1_001))
    const summary = await readSome(fs)
    expect(reads).toHaveLength(1_000)
    expect(summary.units).toHaveLength(1_000)
    expect(summary.unread).toBe(true)
  })

  it("counts a file over the size limit among the 1,000, and reads none past them", async () => {
    const { fs, reads } = sized([
      ...Array.from({ length: 5 }, (_, i) => [`big${i}/tfplan.json`, 65 * MiB] as const),
      ...plans(1_000),
    ])
    const summary = await readSome(fs)
    // Five too big to read, and 995 read; the last five of the folder's files are left unread.
    expect(summary.units).toHaveLength(1_000)
    expect(summary.units.filter((u) => u.error !== undefined)).toHaveLength(5)
    expect(reads).toHaveLength(995)
    expect(summary.unread).toBe(true)
  })

  it("reads 1,000 files with nothing left unread", async () => {
    const { fs } = sized(plans(1_000))
    const summary = await readSome(fs)
    expect(summary.units).toHaveLength(1_000)
    expect(summary).not.toHaveProperty("unread")
  })

  it("walks 10,000 entries at most, and says it stopped", async () => {
    let pulled = 0
    const entries = function* (): Generator<WalkEntry> {
      for (let i = 0; i < 50_000; i++) {
        pulled++
        yield {
          path: `${DIR}/f${i}.txt`,
          relativePath: `f${i}.txt`,
          isFile: true,
          isDirectory: false,
          size: 1,
        }
      }
      yield {
        path: `${DIR}/late.json`,
        relativePath: "late.json",
        isFile: true,
        isDirectory: false,
        size: 1,
      }
    }
    const fs: FileSystemShape = {
      ...testFileSystem(),
      walk: () => Stream.fromIterable(entries()),
      readFileUpTo: () => Effect.succeed({ text: PLAN, truncated: false }),
    }
    const summary = await readSome(fs)
    // A stream pulls its source a chunk at a time: well short of the end.
    expect(pulled).toBeLessThan(20_000)
    expect(summary.units).toEqual([])
    expect(summary.unread).toBe(true)
  })

  it("reads 256 MiB in all at most, and says it stopped", async () => {
    const { fs, reads } = sized(plans(5, 60 * MiB))
    const summary = await readSome(fs)
    expect(reads).toHaveLength(4)
    expect(summary.units.map((u) => u.name)).toEqual(["u0000", "u0001", "u0002", "u0003"])
    expect(summary.unread).toBe(true)
  })

  it("still reads a small file past one that would pass 256 MiB", async () => {
    const { fs, reads } = sized([
      ...plans(4, 60 * MiB),
      ["big/tfplan.json", 60 * MiB],
      ["small/tfplan.json", PLAN.length],
    ])
    const summary = await readSome(fs)
    expect(reads).toHaveLength(5)
    expect(summary.units.map((u) => u.name)).toContain("small")
    expect(summary.unread).toBe(true)
  })

  it("reads files of 256 MiB in all, with nothing left unread", async () => {
    const { fs, reads } = sized(plans(4, 64 * MiB))
    const summary = await readSome(fs)
    expect(reads).toHaveLength(4)
    expect(summary).not.toHaveProperty("unread")
  })

  it("leaves a file unread that would take the bytes read one past 256 MiB", async () => {
    const { fs, reads } = sized([...plans(4, 64 * MiB), ["last/tfplan.json", 1]])
    const summary = await readSome(fs)
    expect(reads).toHaveLength(4)
    expect(summary.units.map((u) => u.name)).not.toContain("last")
    expect(summary.unread).toBe(true)
  })

  /** A walk of `count` entries, the last a plan, the rest files that aren't JSON. */
  const walkOfEntries = (count: number) =>
    Stream.fromIterable(
      Array.from({ length: count }, (_, i): WalkEntry => ({
        path: `${DIR}/${i === count - 1 ? "plan.json" : `f${i}.txt`}`,
        relativePath: i === count - 1 ? "plan.json" : `f${i}.txt`,
        isFile: true,
        isDirectory: false,
        size: i === count - 1 ? PLAN.length : 1,
      })),
    )

  const readsOfEntries = async (count: number) => {
    const reads: string[] = []
    const fs: FileSystemShape = {
      ...testFileSystem(),
      walk: () => walkOfEntries(count),
      readFileUpTo: (path) =>
        Effect.sync(() => {
          reads.push(path)
          return { text: PLAN, truncated: false }
        }),
    }
    return { summary: await readSome(fs), reads }
  }

  it("reads the plan that is the 10,000th entry, with nothing left unread", async () => {
    const { summary, reads } = await readsOfEntries(10_000)
    expect(reads).toEqual([`${DIR}/plan.json`])
    expect(summary.units.map((u) => u.name)).toEqual(["plan"])
    expect(summary).not.toHaveProperty("unread")
  })

  it("leaves unread the plan that is the 10,001st entry, and says so", async () => {
    const { summary, reads } = await readsOfEntries(10_001)
    expect(reads).toEqual([])
    expect(summary.units).toEqual([])
    expect(summary.unread).toBe(true)
  })
})

describe("readPlanDir's memory", () => {
  it("holds one file's parse at a time, however many files it reads", async () => {
    // 600,000 objects parse to about 42 MiB of heap: held at once, three of the eight files read here are 126.
    const text = `[${"{},".repeat(600_000)}0]`
    const heaps: number[] = []
    const fs: FileSystemShape = {
      ...testFileSystem(),
      walk: () => walkOf([0, 1, 2, 3, 4, 5, 6, 7].map((i) => [`f${i}.json`, text.length] as const)),
      readFileUpTo: () =>
        Effect.sync(() => {
          Bun.gc(true)
          heaps.push(process.memoryUsage().heapUsed)
          return { text, truncated: false }
        }),
    }
    await read(fs)
    expect(heaps).toHaveLength(8)
    const [first = 0] = heaps
    const last = heaps.at(-1) ?? 0
    // What the eighth read still holds of the seven files before it. The collector scans the stack
    // conservatively, so it may keep the last of them, or two, but not three.
    expect(Math.round((last - first) / MiB)).toBeLessThan(100)
  })
})

describe("readPlanDir's bounds on what the files hold together", () => {
  /** A plan of 500 resources of 100 short attributes each: 0.6 MB, and 1.6 MB of JSON as a unit. */
  const dense = JSON.stringify({
    format_version: "1.2",
    resource_changes: Array.from({ length: 500 }, (_, i) => ({
      address: `aws_x.r${i}`,
      change: {
        actions: ["create"],
        before: null,
        after: Object.fromEntries(
          Array.from({ length: 100 }, (_unused, k) => [`a${k}`, `${i % 10}`]),
        ),
      },
    })),
  })

  it("holds at most 4 MiB of the units of 400 files of dense plans, with every unit counted", async () => {
    const files = Array.from(
      { length: 400 },
      (_, i) => [`u${String(i).padStart(4, "0")}/tfplan.json`, dense.length] as const,
    )
    const fs: FileSystemShape = {
      ...testFileSystem(),
      walk: () => walkOf(files),
      readFileUpTo: () => Effect.succeed({ text: dense, truncated: false }),
    }
    const summary = await readSome(fs)
    // Kept whole, they are 20 million attributes and 630 MB of JSON.
    const attributes = summary.units
      .flatMap((u) => u.resources)
      .reduce((sum, r) => sum + r.attributes.length, 0)
    expect(attributes).toBeLessThan(100_000)
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(4_194_304)
    // Counted whole: what is left out is counted, and its changes are in the totals.
    expect(summary.units.length + (summary.omittedUnits ?? 0)).toBe(400)
    expect(summary.totals.add).toBe(200_000)
    expect(summary.units.every((u) => u.counts.add === 500)).toBe(true)
  }, 120_000)
})

describe("readPlanDir's bounds on what a file holds", () => {
  /**
   * A plan whose JSON is `depth` levels deep: the file's object, its
   * resource_changes, a resource, its change, then `after` and what it nests.
   */
  const nestedTo = (depth: number): string => {
    const levels = depth - 4
    return `{"format_version":"1.2","resource_changes":[{"address":"x.y","change":{"actions":["create"],"before":null,"after":${'{"a":'.repeat(levels)}1${"}".repeat(levels)}}}]}`
  }

  /** A JSON file of exactly `count` objects and lists: its list and `count - 1` empty objects. */
  const holding = (count: number): string => `[${"{},".repeat(count - 1)}0]`

  const readFiles = (files: Record<string, string>) =>
    readSome(
      testFileSystem(Object.fromEntries(Object.entries(files).map(([k, v]) => [`${DIR}/${k}`, v]))),
    )

  it("reads a plan nested 100 levels deep, and shows one nested 101 as a unit with an error", async () => {
    const summary = await readFiles({
      "ok/tfplan.json": nestedTo(100),
      "deep/tfplan.json": nestedTo(101),
    })
    expect(unitIn(summary, "ok")).toMatchObject({ planned: true })
    expect(unitIn(summary, "ok").resources).toHaveLength(1)
    expect(unitIn(summary, "deep")).toMatchObject({
      planned: false,
      error: "The plan file nests deeper than 100 levels, more than Runbooks reads.",
      resources: [],
    })
  })

  it("shows a file of 4,000,001 objects and lists as a unit with an error, and doesn't parse it", async () => {
    const summary = await readFiles({ "many/tfplan.json": holding(4_000_001) })
    expect(unitIn(summary, "many")).toMatchObject({
      planned: false,
      error:
        "The plan file holds more than 4,000,000 objects and lists, too many for Runbooks to read safely.",
    })
  })

  it("shows each of four such files as a unit with an error", async () => {
    const summary = await readFiles(
      Object.fromEntries([0, 1, 2, 3].map((i) => [`u${i}/tfplan.json`, holding(4_000_001)])),
    )
    expect(
      summary.units.map((u) => [
        u.name,
        u.planned,
        u.error?.includes("more than 4,000,000 objects"),
      ]),
    ).toEqual([0, 1, 2, 3].map((i) => [`u${i}`, false, true]))
  })

  it("shows a file that opens a million lists and never closes them as too deep, not as invalid JSON", async () => {
    const summary = await readFiles({ "open/tfplan.json": "[".repeat(1_000_000) })
    expect(unitIn(summary, "open")).toMatchObject({
      planned: false,
      error: "The plan file nests deeper than 100 levels, more than Runbooks reads.",
    })
  })

  it("counts no bracket inside a string, however it is escaped", async () => {
    const brackets = "[".repeat(500)
    const plan = `{"format_version":"1.2","resource_changes":[],"note":"${brackets}\\"${brackets}\\\\","more":"{{{{"}`
    const summary = await readFiles({ "quoted/tfplan.json": plan })
    expect(unitIn(summary, "quoted")).toMatchObject({ planned: true })
    expect(unitIn(summary, "quoted").error).toBeUndefined()
  })
})
