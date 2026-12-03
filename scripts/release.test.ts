import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/**
 * release.yml, the workflow that builds a release: what its steps run, and
 * with which environment, read from the workflow and run with bash.
 */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `value`'s `key`, when `value` is a map. */
const at = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined)

const ROOT = path.join(import.meta.dir, "..")
const workflow: unknown = Bun.YAML.parse(
  readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8"),
)
const jobs = at(workflow, "jobs")

/** A job's steps. */
const stepsOf = (job: string): ReadonlyArray<unknown> => {
  const steps = at(at(jobs, job), "steps")
  return Array.isArray(steps) ? steps : []
}

let scratch = ""
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "release-workflow-"))
})
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/** Writes an executable bash script into `dir`. */
const writeTool = (dir: string, name: string, body: string) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(path.join(dir, name), 0o755)
}

describe("Validate Release in release.yml: the released app's data folder", () => {
  const SCRIPT = ".github/scripts/release/enforce-app-user-data.sh"
  const CONTRACT = "packages/platform-node/src/mcp/contract.ts"
  const SHA = "0123456789abcdef0123456789abcdef01234567"
  const contract = readFileSync(path.join(ROOT, CONTRACT), "utf8")
  /** contract.ts as it is, with APP_USER_DATA's line set to `value`'s. */
  const withFolder = (value: string) =>
    contract.replace(
      /^export const APP_USER_DATA = .*$/mu,
      `export const APP_USER_DATA = "${value}"`,
    )
  const lineOf = (text: string) =>
    text.split("\n").findIndex((line) => line.startsWith("export const APP_USER_DATA = ")) + 1

  /**
   * The guard's script, run as the step runs it, with a `gh` that answers
   * the API with `answer` (or fails when it is undefined) and records what
   * it was asked.
   */
  const guard = (answer: string | undefined) => {
    const bin = path.join(scratch, "bin")
    writeTool(bin, "gh", 'printf \'%s\\n\' "$@" > "$GH_ASKED"\ncat "$GH_ANSWER"')
    if (answer !== undefined) writeFileSync(path.join(scratch, "answer"), answer)
    const result = Bun.spawnSync(["bash", path.join(ROOT, SCRIPT), SHA], {
      cwd: scratch,
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        GH_TOKEN: "token",
        GITHUB_REPOSITORY: "o/r",
        GH_ASKED: path.join(scratch, "asked"),
        GH_ANSWER: path.join(scratch, "answer"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    let asked: ReadonlyArray<string> = []
    try {
      asked = readFileSync(path.join(scratch, "asked"), "utf8").trimEnd().split("\n")
    } catch {
      // gh was never run.
    }
    return { code: result.exitCode, out: result.stdout.toString(), asked }
  }

  it("runs on the release's commit after its SHA is enforced, and every other job waits on it", () => {
    const steps = stepsOf("validate")
    const names = steps.map((step) => at(step, "name"))
    const index = steps.findIndex((step) => {
      const run = at(step, "run")
      return typeof run === "string" && run.includes(SCRIPT)
    })
    const step = steps[index]
    expect({
      after: index > names.indexOf("Enforce commit SHA target"),
      ref: at(at(step, "env"), "REF"),
      token: at(at(step, "env"), "GH_TOKEN"),
      run: at(step, "run"),
    }).toEqual({
      after: true,
      ref: "${{ steps.resolve.outputs.ref }}",
      token: "${{ secrets.GITHUB_TOKEN }}",
      run: `${SCRIPT} "$REF"`,
    })
    const needsValidate = Object.entries(isRecord(jobs) ? jobs : {})
      .filter(([name]) => name !== "validate")
      .map(([name, job]) => {
        const needs = at(job, "needs")
        return {
          name,
          waits: needs === "validate" || (Array.isArray(needs) && needs.includes("validate")),
        }
      })
    expect(needsValidate.length).toBeGreaterThan(0)
    expect(needsValidate.filter(({ waits }) => !waits)).toEqual([])
  })

  it("reads contract.ts at the release's commit, from GitHub, not the checkout", () => {
    const { asked } = guard(withFolder("runbooks"))
    expect(asked).toEqual([
      "api",
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/o/r/contents/${CONTRACT}?ref=${SHA}`,
    ])
  })

  it("passes a commit whose app keeps its data in runbooks, the released app's folder", () => {
    expect(contract.match(/^export const APP_USER_DATA = "[^"]*"$/gmu)?.length).toBe(1)
    const { code, out } = guard(withFolder("runbooks"))
    expect({ code, out }).toEqual({ code: 0, out: expect.stringContaining(SHA) })
  })

  it("refuses a commit whose app keeps its data in another folder, at its line, saying what to change and why", () => {
    const text = withFolder("runbooks-rebuild")
    const { code, out } = guard(text)
    expect(code).toBe(1)
    expect(out).toStartWith(`::error file=${CONTRACT},line=${lineOf(text)}::`)
    for (const part of [
      'export const APP_USER_DATA = "runbooks-rebuild"',
      "sessions or settings",
      'Set APP_USER_DATA to "runbooks"',
      "e2e/window.spec.ts",
      "docs/src/content/docs/commands/mcp.mdx",
    ])
      expect({ part, found: out.includes(part) }).toEqual({ part, found: true })
  })

  it("refuses when it can't read contract.ts, or contract.ts names no APP_USER_DATA", () => {
    const unread = guard(undefined)
    expect({ code: unread.code, out: unread.out }).toEqual({
      code: 1,
      out: expect.stringContaining(`::error::Could not read ${CONTRACT} at ${SHA}`),
    })
    const none = guard(contract.replace(/^export const APP_USER_DATA = .*$/mu, ""))
    expect({ code: none.code, out: none.out }).toEqual({
      code: 1,
      out: expect.stringContaining("has no `export const APP_USER_DATA = ` line"),
    })
  })
})
