import { afterAll, describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import * as registry from "@runbooks/blocks"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { parseRunbook } from "@runbooks/core/document/parse"
import { boundTestFile, parseTestFile, targetNamed, targetsOf } from "@runbooks/cli/testFile"
import { appVersion } from "@runbooks/cli/appVersion"
import { FIXTURES } from "./baseline.ts"
import { filesIn, PATCH_DIR, patchFiles } from "./behaviour-changes.ts"

const ROOT = path.resolve(import.meta.dir, "..")
const PROPS: Record<string, ReadonlyArray<string>> = JSON.parse(
  readFileSync(path.join(import.meta.dir, "props.json"), "utf8"),
)

function problems(fixture: string): string | undefined {
  const folder = path.join(ROOT, path.dirname(fixture))
  const runbook = path.join(folder, "runbook.mdx")
  const parsed = parseRunbook(readFileSync(runbook, "utf8"), registry, {
    file: runbook,
    appVersion: appVersion(),
  })
  if (parsed._tag === "Invalid")
    return configErrors(parsed)
      .map((e) => `${e.code}: ${e.message}`)
      .join("\n")
  const schema = boundTestFile(targetsOf(parsed.document))
  const result = Effect.runSync(
    Effect.result(parseTestFile(fixture, readFileSync(path.join(ROOT, fixture), "utf8"), schema)),
  )
  return result._tag === "Failure" ? result.failure.message : undefined
}

const PATCHED = mkdtempSync(path.join(tmpdir(), "runbooks-fixture-runbooks-"))
afterAll(() => rmSync(PATCHED, { recursive: true, force: true }))

function runbookAsRun(fixture: string): string {
  const relative = path.join(path.dirname(fixture), "runbook.mdx")
  const original = readFileSync(path.join(ROOT, relative), "utf8")
  const patches = patchFiles().filter((patch) => filesIn(patch).includes(relative))
  if (patches.length === 0) return original
  const copy = path.join(PATCHED, relative)
  mkdirSync(path.dirname(copy), { recursive: true })
  writeFileSync(copy, original)
  for (const patch of patches) {
    execFileSync("git", ["apply", `--include=${relative}`, path.join(PATCH_DIR, patch)], {
      cwd: PATCHED,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: PATCHED,
        GIT_CEILING_DIRECTORIES: path.dirname(PATCHED),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: "pipe",
    })
  }
  const patched = readFileSync(copy, "utf8")
  // git skips a path it can't apply, and still exits 0.
  if (patched === original) throw new Error(`${patches.join(", ")} left ${relative} as it was`)
  return patched
}

function undeclaredAssertedOutputs(fixture: string): string[] {
  const runbook = path.join(ROOT, path.dirname(fixture), "runbook.mdx")
  const parsed = parseRunbook(runbookAsRun(fixture), registry, {
    file: runbook,
    appVersion: appVersion(),
  })
  if (parsed._tag === "Invalid") return []
  const targets = targetsOf(parsed.document)
  const file = Effect.runSync(
    parseTestFile(fixture, readFileSync(path.join(ROOT, fixture), "utf8")),
  )
  return file.tests
    .flatMap((test) => [
      ...(test.steps ?? []).flatMap((step) => step.assertions ?? []),
      ...(test.assertions ?? []),
    ])
    .flatMap((assertion) => {
      if (!("output" in assertion)) return []
      const target = targetNamed(targets, assertion.block)
      if (target?.outputs === undefined || !(target.tag in registry)) return []
      return target.outputs.includes(assertion.output)
        ? []
        : [`${fixture}: ${assertion.type} reads ${assertion.block}.${assertion.output}`]
    })
}

describe("the runbook_test.yml schema, against the fixtures", () => {
  it("has a block for each of 0.35's 22 tags", () => {
    expect(Object.keys(PROPS)).toHaveLength(22)
    expect(Object.keys(PROPS).filter((tag) => !(tag in registry))).toEqual([])
  })

  it("lets a folder picker's root wait for the repository a clone makes", () => {
    const runbook = [
      '<GitClone title="Clone the repository" id="repo" />',
      '<DirPicker title="Pick the environment folder" id="target" repository="repo" />',
    ].join("\n\n")
    const parsed = parseRunbook(runbook, registry, {
      file: "/rb/runbook.mdx",
      appVersion: appVersion(),
    })
    expect(configErrors(parsed).map((e) => `${e.code}: ${e.message}`)).toEqual([])
  })

  it("warns of no prop a fixture sets on a DirPicker: the four it only shows are props", () => {
    const runbooks = FIXTURES.map((fixture) => path.join(path.dirname(fixture), "runbook.mdx"))
    expect(runbooks).toContain("testdata/feature-demos/block-outputs/runbook.mdx")
    const warned = runbooks.flatMap((runbook) => {
      const file = path.join(ROOT, runbook)
      const parsed = parseRunbook(readFileSync(file, "utf8"), registry, {
        file,
        appVersion: appVersion(),
      })
      const warnings = parsed._tag === "Invalid" ? parsed.warnings : parsed.document.warnings
      return warnings
        .filter((warning) => warning.message.startsWith("<DirPicker>"))
        .map((warning) => `${runbook}: ${warning.message}`)
    })
    expect(warned).toEqual([])
  })

  it("decodes every fixture", () => {
    const found: Record<string, string> = {}
    for (const fixture of FIXTURES) {
      const problem = problems(fixture)
      if (problem !== undefined) found[fixture] = problem
    }
    expect(found).toEqual({})
  })

  it("asserts only on outputs their blocks declare, for each block the registry has", () => {
    expect(FIXTURES.flatMap(undeclaredAssertedOutputs)).toEqual([])
  })
})
