import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { numberDeclared } from "../e2e/declared.ts"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const at = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined)

const DIR = path.join(import.meta.dir, "../.github/workflows")
const FILES = readdirSync(DIR)
  .filter((file) => file.endsWith(".yml"))
  .sort()

const parse = (file: string): unknown => Bun.YAML.parse(readFileSync(path.join(DIR, file), "utf8"))

const jobsOf = (file: string): ReadonlyArray<readonly [string, unknown]> => {
  const jobs = at(parse(file), "jobs")
  return isRecord(jobs) ? Object.entries(jobs) : []
}

const stepsOf = (job: unknown): ReadonlyArray<unknown> => {
  const steps = at(job, "steps")
  return Array.isArray(steps) ? steps : []
}

describe("the workflows' jobs", () => {
  it("each have a time limit, so a hung step fails the job rather than holding a runner six hours", () => {
    const unbounded = FILES.flatMap((file) =>
      jobsOf(file)
        .filter(([, job]) => {
          const limit = at(job, "timeout-minutes")
          return typeof limit !== "number" || !(limit > 0)
        })
        .map(([name]) => `${file} ${name}`),
    )
    expect(FILES).toContain("release.yml")
    expect(unbounded).toEqual([])
  })
})

describe("the workflows' step limits", () => {
  it("fit in their job's limit, which is more than the steps' own add up to", () => {
    const stepLimit = (step: unknown) => {
      const limit = at(step, "timeout-minutes")
      return typeof limit === "number" ? limit : 0
    }
    const limits = FILES.flatMap((file) =>
      jobsOf(file).map(([name, job]) => ({
        job: `${file} ${name}`,
        limit: Number(at(job, "timeout-minutes")),
        steps: stepsOf(job).reduce((sum: number, step) => sum + stepLimit(step), 0),
      })),
    )
    expect(limits.some(({ steps }) => steps > 0)).toBe(true)
    expect(limits.filter(({ limit, steps }) => !(limit > steps)).map(({ job }) => job)).toEqual([])
  })

  it("give the runbook tests' job longer than the baseline gate gives its own run of them", () => {
    const job = jobsOf("test.yml").find(([name]) => name === "test-runbooks")?.[1]
    expect(Number(at(job, "timeout-minutes")) * 60_000).toBeGreaterThan(
      numberDeclared("baseline/gate/fixtures.ts", "RUN_TIMEOUT_MILLIS"),
    )
  })
})

describe("the workflows' checkouts", () => {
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

describe("the workflows' triggers, actions and secrets", () => {
  it("never run on pull_request_target, which gives a fork's pull request the repository's secrets", () => {
    const triggers = FILES.flatMap((file) => {
      const on = at(parse(file), "on")
      const names = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {})
      return names.map((name) => ({ file, name: String(name) }))
    })
    expect(triggers.length).toBeGreaterThan(0)
    expect(triggers.filter(({ name }) => name === "pull_request_target")).toEqual([])
  })

  it("run each action at a full commit SHA, with its version in a comment", () => {
    const uses = FILES.flatMap((file) =>
      readFileSync(path.join(DIR, file), "utf8")
        .split("\n")
        .flatMap((line, index) => {
          const found = /^\s*(?:-\s+)?uses:\s*(\S+?)@(\S+)\s*(?:#\s*(\S.*))?$/u.exec(line)
          return found === null
            ? []
            : [{ where: `${file}:${index + 1}`, ref: found[2] ?? "", version: found[3] ?? "" }]
        }),
    )
    expect(uses.length).toBeGreaterThan(0)
    expect(
      uses
        .filter(
          ({ ref, version }) => !/^[0-9a-f]{40}$/u.test(ref) || !/^v\d+(\.\d+)*$/u.test(version),
        )
        .map(({ where }) => where),
    ).toEqual([])
  })

  it("hold no secret in a workflow's or a job's env, only in the steps that use it", () => {
    const holding = FILES.flatMap((file) => [
      ...(JSON.stringify(at(parse(file), "env") ?? "").includes("secrets.") ? [file] : []),
      ...jobsOf(file)
        .filter(([, job]) => JSON.stringify(at(job, "env") ?? "").includes("secrets."))
        .map(([name]) => `${file} ${name}`),
    ])
    expect(holding).toEqual([])
  })

  it("never grant write-all", () => {
    const granting = FILES.flatMap((file) => [
      ...(at(parse(file), "permissions") === "write-all" ? [file] : []),
      ...jobsOf(file)
        .filter(([, job]) => at(job, "permissions") === "write-all")
        .map(([name]) => `${file} ${name}`),
    ])
    expect(granting).toEqual([])
  })

  it("grant contents: write only to the release jobs that call gh release", () => {
    const writes = (permissions: unknown): boolean => at(permissions, "contents") === "write"
    const granting = FILES.flatMap((file) => [
      ...(writes(at(parse(file), "permissions")) ? [file] : []),
      ...jobsOf(file)
        .filter(([, job]) => writes(at(job, "permissions")))
        .map(([name]) => `${file} ${name}`),
    ])
    expect(granting.sort()).toEqual(["release.yml upload-assets", "release.yml validate"])
  })

  it("put no ${{ }} expression in a run: body, where its value would be read as shell code", () => {
    const expanding = FILES.flatMap((file) =>
      jobsOf(file).flatMap(([job, body]) =>
        stepsOf(body)
          .filter((step) => {
            const run = at(step, "run")
            return typeof run === "string" && run.includes("${{")
          })
          .map((step) => `${file} ${job}: ${String(at(step, "name") ?? at(step, "run"))}`),
      ),
    )
    expect(expanding).toEqual([])
  })
})
