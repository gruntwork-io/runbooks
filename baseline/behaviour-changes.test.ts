import { afterAll, describe, expect, it } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { configErrors } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"
import { loadConfig } from "../cli/test/config.ts"
import { RUNBOOKS_VERSION } from "../src/runbooks-version.ts"
import { E2E_SPECS, FIXTURES, STEP_0_E2E_SPECS } from "./baseline.ts"
import { CHANGES, filesIn, PATCH_DIR, PATCHES, patchFiles } from "./behaviour-changes.ts"
import { BLOCKS } from "./standIns.ts"

const ROOT = path.resolve(import.meta.dir, "..")
const work = mkdtempSync(path.join(tmpdir(), "behaviour-changes-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const sorted = (items: Iterable<string>) => [...items].sort((a, b) => a.localeCompare(b))

/** The fixture folders and specs a patch may touch, plus the fixture the e2e specs open. */
const BASELINE_FILES = [
  ...FIXTURES.map((f) => `${path.dirname(f)}/`),
  "testdata/kitchen-sink/",
  ...E2E_SPECS,
  ...STEP_0_E2E_SPECS,
]

/** The runbooks the fixtures and the e2e specs open. */
const RUNBOOKS = [
  ...FIXTURES.map((f) => path.join(path.dirname(f), "runbook.mdx")),
  "testdata/kitchen-sink/runbook.mdx",
]

/** Applies patches to a copy of the files given and the files they touch, in a folder of its own. */
function apply(
  name: string,
  patches: ReadonlyArray<string>,
  files: ReadonlyArray<string> = [],
): { dir: string; status: number; stderr: string } {
  const dir = path.join(work, name)
  for (const file of new Set([...files, ...patches.flatMap(filesIn)])) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    copyFileSync(path.join(ROOT, file), path.join(dir, file))
  }
  const result = Bun.spawnSync(["git", "apply", ...patches.map((p) => path.join(PATCH_DIR, p))], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: work, GIT_CONFIG_NOSYSTEM: "1" },
  })
  return { dir, status: result.exitCode, stderr: result.stderr.toString() }
}

describe("the behaviour changes, against today's tree", () => {
  it("lists every patch on disk, and only those", () => {
    expect(patchFiles()).toEqual(sorted(Object.keys(PATCHES)))
  })

  it("pins each of the seventeen changes with a patch, or says why nothing relies on it", () => {
    const pinned = new Set(Object.values(PATCHES).flat())
    expect(Object.keys(CHANGES)).toHaveLength(17)
    const neither = Object.entries(CHANGES)
      .filter(
        ([id, change]) =>
          pinned.has(id as keyof typeof CHANGES) === (change.unpinned !== undefined),
      )
      .map(([id]) => id)
    expect(neither).toEqual([])
  })

  it("touches only baseline fixtures and e2e specs", () => {
    const outside = patchFiles().flatMap((patch) =>
      filesIn(patch)
        .filter(
          (file) => !BASELINE_FILES.some((allowed) => file === allowed || file.startsWith(allowed)),
        )
        .map((file) => `${patch}: ${file}`),
    )
    expect(outside).toEqual([])
  })

  for (const patch of patchFiles()) {
    it(`${patch} applies, and leaves each runbook_test.yml loadable`, () => {
      const { dir, status, stderr } = apply(patch, [patch])
      expect(stderr).toBe("")
      expect(status).toBe(0)
      for (const file of filesIn(patch).filter((f) => f.endsWith("runbook_test.yml"))) {
        expect(loadConfig(path.join(dir, file)).tests.length).toBeGreaterThan(0)
      }
    })
  }

  // A required `title`, and a `repository` naming the block whose repository
  // a pull request or a worktree Template uses (`requiredTitle`, `repository`).
  it("leaves no block in a runbook they patch, or in one they don't, without the title or repository its block requires", () => {
    const { dir, status, stderr } = apply("all", patchFiles(), RUNBOOKS)
    expect(stderr).toBe("")
    expect(status).toBe(0)
    const unnamed = RUNBOOKS.flatMap((runbook) => {
      const file = path.join(dir, runbook)
      const parsed = parseRunbook(readFileSync(file, "utf8"), BLOCKS, {
        file,
        appVersion: RUNBOOKS_VERSION,
      })
      return configErrors(parsed)
        .filter((error) => error.location.prop === "title" || error.location.prop === "repository")
        .map((error) => `${runbook}:${error.location.span.start.line}: ${error.message}`)
    })
    expect(unnamed).toEqual([])
  })
})
