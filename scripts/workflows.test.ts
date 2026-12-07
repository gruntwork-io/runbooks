import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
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
const FILES = readdirSync(DIR)
  .filter((file) => file.endsWith(".yml"))
  .sort()

const parse = (file: string): unknown => Bun.YAML.parse(readFileSync(path.join(DIR, file), "utf8"))

/** Each job of a workflow, by its id. */
const jobsOf = (file: string): ReadonlyArray<readonly [string, unknown]> => {
  const jobs = at(parse(file), "jobs")
  return isRecord(jobs) ? Object.entries(jobs) : []
}

/** A job's steps. */
const stepsOf = (job: unknown): ReadonlyArray<unknown> => {
  const steps = at(job, "steps")
  return Array.isArray(steps) ? steps : []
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

describe("the workflows' checkouts", () => {
  /** Each checkout step, as `<file> <job>`, with whether it keeps the token in .git/config. */
  const checkouts = FILES.flatMap((file) =>
    jobsOf(file).flatMap(([job, body]) =>
      stepsOf(body)
        .filter((step) => {
          const uses = at(step, "uses")
          return typeof uses === "string" && uses.startsWith("actions/checkout@")
        })
        .map((step) => ({
          where: `${file} ${job}`,
          keepsToken: at(at(step, "with"), "persist-credentials") !== false,
        })),
    ),
  )

  it("leave the job's token out of .git/config, where every later step's code could read it", () => {
    expect(checkouts.length).toBeGreaterThan(0)
    expect(checkouts.filter(({ keepsToken }) => keepsToken).map(({ where }) => where)).toEqual([])
  })
})
