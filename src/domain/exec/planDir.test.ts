import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { Effect } from "effect"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"
import { readPlanDir } from "./planDir.ts"
import { MAX_PLAN_FILE_BYTES, summarizePlanDir, type PlanDirFile } from "./planSummary.ts"

// readPlanDir on a real directory, through the real file system layer: what
// a script leaves in $RUNBOOK_PLAN_DIR, including files it can't use.

const FIXTURES = join(import.meta.dir, "../../../testdata/test-fixtures/terragrunt-plans")
const FIXTURE_FILES = [
  "report.json",
  "subscriptions/dev/tfplan.json",
  "subscriptions/prod/tfplan.json",
  "subscriptions/staging/tfplan.json",
]

const read = (dir: string) =>
  Effect.runPromise(readPlanDir(dir).pipe(Effect.provide(NodeFileSystemLive)))

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-dir-test-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function put(relativePath: string, content: string) {
  mkdirSync(dirname(join(dir, relativePath)), { recursive: true })
  writeFileSync(join(dir, relativePath), content)
}

function copyFixtures() {
  for (const file of FIXTURE_FILES) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    copyFileSync(join(FIXTURES, file), join(dir, file))
  }
}

describe("readPlanDir", () => {
  it("summarizes the plans and run report in the directory, as summarizePlanDir does", async () => {
    copyFixtures()
    const expected = summarizePlanDir(
      FIXTURE_FILES.map((relativePath): PlanDirFile => ({
        relativePath,
        content: { json: JSON.parse(readFileSync(join(FIXTURES, relativePath), "utf8")) },
      })),
    )
    expect(await read(dir)).toEqual(expected)
  })

  it("reads only .json files, whatever the case of the extension", async () => {
    copyFixtures()
    // A binary plan, a log and a note are left where the script wrote them.
    put("subscriptions/dev/tfplan", "\u0000binary plan")
    put("subscriptions/dev/plan.log", "not a plan")
    put("README.txt", "{")
    put("live/upper/TFPLAN.JSON", JSON.stringify({ format_version: "1.2", resource_changes: [] }))
    const summary = (await read(dir))!
    expect(summary.units.map((u) => u.name).sort()).toEqual([
      "live/upper",
      "subscriptions/dev",
      "subscriptions/prod",
      "subscriptions/staging",
    ])
    expect(summary.units.every((u) => !u.error)).toBe(true)
  })

  it("shows a file that isn't valid JSON as a unit with an error", async () => {
    copyFixtures()
    put("live/broken/tfplan.json", '{"format_version": "1.2", "resource_changes": [')
    const broken = (await read(dir))!.units.find((u) => u.name === "live/broken")!
    expect(broken).toMatchObject({ planned: false, error: "The file isn't valid JSON." })
    expect(broken.resources).toEqual([])
  })

  it("doesn't read a file over the size limit, and says how big it is", async () => {
    copyFixtures()
    const big = join(dir, "live/huge/tfplan.json")
    mkdirSync(dirname(big), { recursive: true })
    // Sparse: its size is past the limit, but nothing is written to disk.
    writeFileSync(big, "")
    truncateSync(big, MAX_PLAN_FILE_BYTES + 1024 * 1024)
    const huge = (await read(dir))!.units.find((u) => u.name === "live/huge")!
    expect(huge).toMatchObject({
      planned: false,
      error: "The plan file is 65 MiB, over the 64 MiB Runbooks reads.",
    })
  })

  it("reads a file exactly at the size limit", async () => {
    const atLimit = join(dir, "live/edge/tfplan.json")
    mkdirSync(dirname(atLimit), { recursive: true })
    // Valid JSON padded with spaces to the limit.
    const json = JSON.stringify({ format_version: "1.2", resource_changes: [] })
    writeFileSync(atLimit, json + " ".repeat(MAX_PLAN_FILE_BYTES - json.length))
    const edge = (await read(dir))!.units.find((u) => u.name === "live/edge")!
    expect(edge.error).toBeUndefined()
    expect(edge.planned).toBe(true)
  })

  it.skipIf(process.getuid?.() === 0)(
    "shows a file it can't read as a unit with an error",
    async () => {
      copyFixtures()
      put("live/locked/tfplan.json", "{}")
      chmodSync(join(dir, "live/locked/tfplan.json"), 0o000)
      try {
        const locked = (await read(dir))!.units.find((u) => u.name === "live/locked")!
        expect(locked).toMatchObject({ planned: false, error: "The file couldn't be read." })
      } finally {
        chmodSync(join(dir, "live/locked/tfplan.json"), 0o644)
      }
    },
  )

  it("gives null for a directory the script wrote nothing to", async () => {
    expect(await read(dir)).toBeNull()
  })

  it("gives null for a directory that isn't there", async () => {
    expect(await read(join(dir, "missing"))).toBeNull()
  })
})
