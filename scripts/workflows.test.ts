import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

/**
 * The rules every workflow in .github/workflows keeps, read from the files:
 * what a job may hold, and what a step leaves behind.
 */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `value`'s `key`, when `value` is a map. */
const at = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined)

const DIR = path.join(import.meta.dir, "../.github/workflows")

const parse = (file: string): unknown => Bun.YAML.parse(readFileSync(path.join(DIR, file), "utf8"))

/** Each job of a workflow, by its id. */
const jobsOf = (file: string): ReadonlyArray<readonly [string, unknown]> => {
  const jobs = at(parse(file), "jobs")
  return isRecord(jobs) ? Object.entries(jobs) : []
}

describe("the workflows' jobs", () => {
  it("each have a time limit in test.yml, so a hung step fails the job rather than holding a runner six hours", () => {
    const unbounded = jobsOf("test.yml")
      .filter(([, job]) => {
        const limit = at(job, "timeout-minutes")
        return typeof limit !== "number" || !(limit > 0)
      })
      .map(([name]) => name)
    expect(unbounded).toEqual([])
  })
})
