import { afterAll, describe, expect, it } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { parseTestFile } from "@runbooks/cli/testFile"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { parseRunbook } from "@runbooks/core/document/parse"
import { version as RUNBOOKS_VERSION } from "../package.json" with { type: "json" }
import { FIXTURES } from "./baseline.ts"
import { CHANGES, filesIn, PATCH_DIR, PATCHES, patchFiles } from "./behaviour-changes.ts"
import { E2E_COUNTERPARTS, itemsOf } from "./gate/e2eSpecs.ts"
import { BLOCKS } from "./standIns.ts"

const ROOT = path.resolve(import.meta.dir, "..")
const work = mkdtempSync(path.join(tmpdir(), "behaviour-changes-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const sorted = (items: Iterable<string>) => [...items].sort((a, b) => a.localeCompare(b))

/** The fixture folders a patch may touch: kitchen-sink's, the runbook the old e2e specs opened, among them. */
const BASELINE_FILES = FIXTURES.map((f) => `${path.dirname(f)}/`)

/** The runbooks the fixtures and the old e2e specs open. */
const RUNBOOKS = FIXTURES.map((f) => path.join(path.dirname(f), "runbook.mdx"))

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

  it("pins each of the fifty-eight changes with a patch or an old e2e spec the map names it for, or says why nothing relies on it", () => {
    const pinned = new Set([
      ...Object.values(PATCHES).flat(),
      ...itemsOf(E2E_COUNTERPARTS).flatMap(({ item }) => ("change" in item ? [item.change] : [])),
    ])
    expect(Object.keys(CHANGES)).toHaveLength(58)
    const neither = Object.entries(CHANGES)
      .filter(
        ([id, change]) =>
          pinned.has(id as keyof typeof CHANGES) === (change.unpinned !== undefined),
      )
      .map(([id]) => id)
    expect(neither).toEqual([])
  })

  it("touches only baseline fixtures", () => {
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
        const parsed = Effect.runSync(
          parseTestFile(file, readFileSync(path.join(dir, file), "utf8")),
        )
        expect(parsed.tests.length).toBeGreaterThan(0)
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

  // The window opens a runbook in the tree as the tree holds it, with no patch
  // applied, so a block that lacks the title or repository it requires shows as
  // misconfigured there. Only these runbooks may, each until its patch is in the
  // tree: demo2's and homepage-demo's patches are what e2e/sample-runbooks.spec.ts
  // opens, finish's and prerequisites' also rewrite their scripts for
  // $RUNBOOK_ENV, and the rest name a repository.
  const WAITING_ON_THEIR_PATCHES: Readonly<Record<string, "requiredTitle" | "repository">> = {
    "testdata/feature-demos/file-workspace/runbook.mdx": "repository",
    "testdata/feature-demos/finish/runbook.mdx": "requiredTitle",
    "testdata/feature-demos/github-pull-request/runbook.mdx": "repository",
    "testdata/feature-demos/prerequisites/runbook.mdx": "requiredTitle",
    "testdata/kitchen-sink/runbook.mdx": "repository",
    "testdata/sample-runbooks/demo2/runbook.mdx": "requiredTitle",
    "testdata/sample-runbooks/homepage-demo/runbook.mdx": "requiredTitle",
    "testdata/sample-runbooks/next-app/runbook.mdx": "repository",
  }

  it("leaves a block without its title or repository, as the tree holds the runbooks, only in those still waiting on their patches", () => {
    const misconfigured = RUNBOOKS.filter((runbook) => {
      const file = path.join(ROOT, runbook)
      const parsed = parseRunbook(readFileSync(file, "utf8"), BLOCKS, {
        file,
        appVersion: RUNBOOKS_VERSION,
      })
      return configErrors(parsed).some(
        (error) => error.location.prop === "title" || error.location.prop === "repository",
      )
    })
    expect(sorted(misconfigured)).toEqual(sorted(Object.keys(WAITING_ON_THEIR_PATCHES)))
    // Each is one a patch rewrites for that change.
    const unpatched = Object.entries(WAITING_ON_THEIR_PATCHES).filter(
      ([runbook, change]) =>
        !Object.entries(PATCHES).some(
          ([patch, changes]) => changes.includes(change) && filesIn(patch).includes(runbook),
        ),
    )
    expect(unpatched).toEqual([])
  })
})
