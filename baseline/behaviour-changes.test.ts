import { afterAll, describe, expect, it } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import * as registry from "@runbooks/blocks"
import { parseTestFile } from "@runbooks/cli/testFile"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { loadRunbook } from "@runbooks/core/document/load"
import { parseRunbook } from "@runbooks/core/document/parse"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { version as RUNBOOKS_VERSION } from "../package.json" with { type: "json" }
import { FIXTURES } from "./baseline.ts"
import { CHANGES, filesIn, PATCH_DIR, PATCHES, patchFiles } from "./behaviour-changes.ts"

const ROOT = path.resolve(import.meta.dir, "..")
const work = mkdtempSync(path.join(tmpdir(), "behaviour-changes-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const sorted = (items: Iterable<string>) => [...items].sort((a, b) => a.localeCompare(b))

const BASELINE_FILES = FIXTURES.map((f) => `${path.dirname(f)}/`)

const RUNBOOKS = FIXTURES.map((f) => path.join(path.dirname(f), "runbook.mdx"))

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

describe("the behaviour changes, against the tree", () => {
  it("lists every patch on disk, and only those", () => {
    expect(patchFiles()).toEqual(sorted(Object.keys(PATCHES)))
  })

  it("pins each of the seventy-four changes with a patch or the old e2e specs it broke, or says why nothing relies on it", () => {
    const patched = new Set(Object.values(PATCHES).flat())
    expect(Object.keys(CHANGES)).toHaveLength(74)
    const neither = Object.entries(CHANGES)
      .filter(
        ([id, change]) =>
          (patched.has(id as keyof typeof CHANGES) || (change.oldSpecs ?? []).length > 0) ===
          (change.unpinned !== undefined),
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

  it("leaves no block in a runbook they patch, or in one they don't, without the title or repository its block requires", () => {
    const { dir, status, stderr } = apply("all", patchFiles(), RUNBOOKS)
    expect(stderr).toBe("")
    expect(status).toBe(0)
    const unnamed = RUNBOOKS.flatMap((runbook) => {
      const file = path.join(dir, runbook)
      const parsed = parseRunbook(readFileSync(file, "utf8"), registry, {
        file,
        appVersion: RUNBOOKS_VERSION,
      })
      return configErrors(parsed)
        .filter((error) => error.location.prop === "title" || error.location.prop === "repository")
        .map((error) => `${runbook}:${error.location.span.start.line}: ${error.message}`)
    })
    expect(unnamed).toEqual([])
  })

  it("opens the patched kitchen-sink with no configuration error, and each block that has an id in the order written", async () => {
    const whole = [...new Bun.Glob("testdata/kitchen-sink/**").scanSync(ROOT)]
    const { dir } = apply("kitchen", ["kitchen-sink.patch"], whole)
    const file = path.join(dir, "testdata/kitchen-sink/runbook.mdx")
    const loaded = await Effect.runPromise(
      loadRunbook(file, registry, { appVersion: RUNBOOKS_VERSION }).pipe(
        Effect.provide(NodeFileSystemLive),
      ),
    )
    expect(configErrors(loaded)).toEqual([])
    const { blocks } = loaded._tag === "Parsed" ? loaded.document : expect.unreachable()
    expect(blocks.flatMap(({ idAsWritten }) => idAsWritten ?? []).join(" ")).toBe(
      "all-types simple-inline-cmd setup-outputs cmd-with-inputs consume-outputs cmd-inline-inputs " +
        "inline-cmd-vars list-complex-data users-list teams-list check-pass check-warn " +
        "check-with-inputs check-tool-inputs sample-config simple-inline-tpl output-preview " +
        "gen-file-tpl combined-tpl set-env verify-env change-dir verify-workdir capture-files " +
        "logging-demo defaults-merge overrides-merge merged-inputs-cmd aws-auth-test gh-auth-test " +
        "google-auth-test aws-cmd gh-cmd gcp-cmd clone-test pr-test dir-picker-test expr-test expr-check",
    )
  })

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

  it("leaves a block without its title or repository, as the tree holds the runbooks, only in those waiting on their patches", () => {
    const misconfigured = RUNBOOKS.filter((runbook) => {
      const file = path.join(ROOT, runbook)
      const parsed = parseRunbook(readFileSync(file, "utf8"), registry, {
        file,
        appVersion: RUNBOOKS_VERSION,
      })
      return configErrors(parsed).some(
        (error) => error.location.prop === "title" || error.location.prop === "repository",
      )
    })
    expect(sorted(misconfigured)).toEqual(sorted(Object.keys(WAITING_ON_THEIR_PATCHES)))
    const unpatched = Object.entries(WAITING_ON_THEIR_PATCHES).filter(
      ([runbook, change]) =>
        !Object.entries(PATCHES).some(
          ([patch, changes]) => changes.includes(change) && filesIn(patch).includes(runbook),
        ),
    )
    expect(unpatched).toEqual([])
  })
})
