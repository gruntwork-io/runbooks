import { describe, expect, it } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/**
 * test.yml's CI Summary job: the one check a pull request's merge waits
 * on. Its Check results script is read from test.yml and run with bash
 * under each case, with only the environment the job gives it.
 */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `value`'s `key`, when `value` is a map. */
const at = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined)

const workflow: unknown = Bun.YAML.parse(
  readFileSync(path.join(import.meta.dir, "../.github/workflows/test.yml"), "utf8"),
)
const summary = at(at(workflow, "jobs"), "ci-summary")
const needsOf = at(summary, "needs")
const needs = Array.isArray(needsOf)
  ? needsOf.filter((job): job is string => typeof job === "string")
  : []
const stepsOf = at(summary, "steps")
const check = (Array.isArray(stepsOf) ? stepsOf : []).find(
  (step: unknown) => at(step, "name") === "Check results",
)
const runOf = at(check, "run")
const script = typeof runOf === "string" ? runOf : ""
/** The step's env, each value as test.yml writes it. */
const env = new Map<string, string>()
const envOf = at(check, "env")
if (isRecord(envOf))
  for (const [name, value] of Object.entries(envOf))
    if (typeof value === "string") env.set(name, value)

/** The env names of the test jobs' results: every one but the Stack tip's. */
const RESULTS = [...env.keys()].filter(
  (name) => name.endsWith("_RESULT") && name !== "STACK_TIP_RESULT",
)

const allResults = (result: string) => Object.fromEntries(RESULTS.map((name) => [name, result]))

/** The script's exit code and output, run with `vars` and a PATH only. */
const run = (vars: Readonly<Record<string, string>>) => {
  const result = Bun.spawnSync(["bash", "-e", "-c", script], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...vars },
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: result.exitCode, out: result.stdout.toString() }
}

const COVERED = "Not the stack's tip: #3's run covers this pull request."
const decided = { STACK_TIP_RESULT: "success" }

describe("CI Summary in test.yml", () => {
  it("has a Check results script, and gets the result of each job it needs", () => {
    expect(script).not.toBe("")
    // Each test job's result, from its own result: an output or another job's would pass a failure.
    const jobs = RESULTS.map(
      (name) => /^\$\{\{ needs\.([a-z0-9-]+)\.result \}\}$/.exec(env.get(name) ?? "")?.[1] ?? name,
    )
    expect([...jobs, "stack-tip"].sort()).toEqual([...needs].sort())
    expect(env.get("STACK_TIP_RESULT")).toBe("${{ needs.stack-tip.result }}")
    expect(env.get("TESTED")).toBe("${{ needs.stack-tip.outputs.run }}")
    expect(env.get("COVERED_BY")).toBe("${{ needs.stack-tip.outputs.covered-by }}")
  })

  it("needs every job that needs the Stack tip, whatever its `if`, so a new one can't fail outside it", () => {
    const jobs = at(workflow, "jobs")
    const needsStackTip = (job: unknown) => {
      const of = at(job, "needs")
      return of === "stack-tip" || (Array.isArray(of) && of.includes("stack-tip"))
    }
    // Cancel below tests nothing: it cancels the runs of the pull requests below the tip.
    const testing = Object.entries(isRecord(jobs) ? jobs : {})
      .filter(([name, job]) => !["ci-summary", "cancel-below"].includes(name) && needsStackTip(job))
      .map(([name]) => name)
    expect(testing).toEqual(expect.arrayContaining(["test-unit", "baseline-gate"]))
    expect(testing.filter((name) => !needs.includes(name))).toEqual([])
  })

  it("passes a covered pull request, saying which tip covers it", () => {
    const { code, out } = run({
      ...decided,
      TESTED: "false",
      COVERED_BY: COVERED,
      ...allResults("skipped"),
    })
    expect(code).toBe(0)
    expect(out).toContain(COVERED)
  })

  it("fails a run=false with no covered-by line, and any run but true or false", () => {
    for (const { tested, covered } of [
      { tested: "false", covered: "" },
      { tested: "", covered: "" },
      { tested: "", covered: COVERED },
      { tested: "yes", covered: COVERED },
      { tested: "TRUE", covered: COVERED },
      { tested: "false ", covered: COVERED },
    ])
      expect({
        tested,
        code: run({ ...decided, TESTED: tested, COVERED_BY: covered, ...allResults("skipped") })
          .code,
      }).toEqual({ tested, code: 1 })
  })

  it("fails when the Stack tip job did not succeed, whatever it gave", () => {
    for (const result of ["failure", "cancelled", "skipped", ""])
      expect({
        result,
        code: run({
          STACK_TIP_RESULT: result,
          TESTED: "false",
          COVERED_BY: COVERED,
          ...allResults("skipped"),
        }).code,
      }).toEqual({ result, code: 1 })
  })

  it("waits at most 5 minutes on each gate job, so a hung gh fails the gate rather than holding the tests", () => {
    const jobs = at(workflow, "jobs")
    for (const name of ["stack-tip", "cancel-below"])
      expect({ name, timeout: at(at(jobs, name), "timeout-minutes") }).toEqual({ name, timeout: 5 })
  })

  it("bounds each job that fetches the boilerplate CLI or the plugin binaries, so a stalled download fails it rather than holding it six hours", () => {
    const jobs = at(workflow, "jobs")
    const fetching = Object.entries(isRecord(jobs) ? jobs : {}).filter(([, job]) => {
      const steps = at(job, "steps")
      return (Array.isArray(steps) ? steps : []).some((step: unknown) => {
        const command = at(step, "run")
        return (
          typeof command === "string" && /\bjust fetch-(?:boilerplate|plugins)\b/u.test(command)
        )
      })
    })
    expect(fetching.map(([name]) => name)).toEqual(
      expect.arrayContaining(["test-runbooks", "test-runbooks-app-token"]),
    )
    for (const [name, job] of fetching) {
      const timeout = at(job, "timeout-minutes")
      expect({ name, bounded: typeof timeout === "number" && timeout > 0 }).toEqual({
        name,
        bounded: true,
      })
    }
  })

  it("passes a tested run whose jobs all succeeded", () => {
    expect(run({ ...decided, TESTED: "true", ...allResults("success") }).code).toBe(0)
  })

  it("fails a tested run when any one job failed, was cancelled or was skipped", () => {
    expect(RESULTS.length).toBe(11)
    for (const name of RESULTS)
      // Skipped too: each test job's only condition is run=true, so a tested run skips none.
      for (const result of ["failure", "cancelled", "skipped"])
        expect({
          name,
          result,
          code: run({ ...decided, TESTED: "true", ...allResults("success"), [name]: result }).code,
        }).toEqual({ name, result, code: 1 })
  })
})

describe("Baseline Gate in test.yml", () => {
  const job = at(at(workflow, "jobs"), "baseline-gate")
  const stepsOfJob = at(job, "steps")
  const steps: ReadonlyArray<unknown> = Array.isArray(stepsOfJob) ? stepsOfJob : []

  const GATES = ["gate-e2e-specs", "gate-fakes", "gate-toy-block-count", "gate-toy-block"]

  /** The steps whose command runs `just <recipe>`, by its whole name, each with the flags after it. */
  const running = (recipe: string) =>
    steps.flatMap((step) => {
      const command = at(step, "run")
      if (typeof command !== "string") return []
      const found = new RegExp(`(?:^|\\s)just ${recipe}(?![\\w-])(.*)$`, "mu").exec(command)
      return found === null ? [] : [{ step, command, flags: (found[1] ?? "").trim() }]
    })

  it("runs each gate once, in a step of its own, with no flag, so the toy block's runs its window too", () => {
    expect(GATES.map((gate) => ({ gate, flags: running(gate).map(({ flags }) => flags) }))).toEqual(
      GATES.map((gate) => ({ gate, flags: [""] })),
    )
  })

  it("runs the toy block's gate under xvfb, its X server kept from resetting as E2E Tests' is", () => {
    const command = running("gate-toy-block")[0]?.command ?? ""
    expect({
      wrapper: command.split(" ")[0],
      serverArgs: (/--server-args="([^"]*)"/u.exec(command)?.[1] ?? "").split(" "),
    }).toEqual({ wrapper: "xvfb-run", serverArgs: expect.arrayContaining(["-noreset"]) })
  })

  it("runs each gate even when a step before it failed, a setup step or a gate, and fails the job on any gate", () => {
    expect(at(job, "continue-on-error")).toBeUndefined()
    for (const gate of GATES)
      for (const { step } of running(gate))
        expect({
          gate,
          if: at(step, "if"),
          continueOnError: at(step, "continue-on-error"),
        }).toEqual({ gate, if: "${{ !cancelled() }}", continueOnError: undefined })
  })
})

describe("Packaged E2E Tests in test.yml", () => {
  const job = at(at(workflow, "jobs"), "test-e2e-packaged")
  const stepsOfJob = at(job, "steps")
  const steps: ReadonlyArray<unknown> = Array.isArray(stepsOfJob) ? stepsOfJob : []
  const specs = steps.findIndex((step) => {
    const command = at(step, "run")
    return typeof command === "string" && /(?:^|\s)just test-e2e-packaged(?![\w-])/mu.test(command)
  })

  it("runs the specs under xvfb, its X server kept from resetting as E2E Tests' is", () => {
    const command = String(at(steps[specs], "run"))
    expect({
      wrapper: command.split(" ")[0],
      serverArgs: (/--server-args="([^"]*)"/u.exec(command)?.[1] ?? "").split(" "),
    }).toEqual({ wrapper: "xvfb-run", serverArgs: expect.arrayContaining(["-noreset"]) })
  })

  it("runs the package's runbooks-test and uploads the report even when the specs failed", () => {
    expect(specs).toBeGreaterThan(0)
    const after = steps.slice(specs + 1)
    expect(after.map((step) => String(at(step, "run") ?? at(step, "uses")))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^just check-packaged-cli /u),
        expect.stringMatching(/^actions\/upload-artifact@/u),
      ]),
    )
    for (const step of after)
      expect({ step: at(step, "name"), if: at(step, "if") }).toEqual({
        step: at(step, "name"),
        if: "${{ !cancelled() }}",
      })
  })

  it("fails the job, and so CI Summary, when any step fails: no step or job continues on error", () => {
    expect(at(job, "continue-on-error")).toBeUndefined()
    expect(steps.length).toBeGreaterThan(specs)
    for (const step of steps)
      expect({ step: at(step, "name"), continueOnError: at(step, "continue-on-error") }).toEqual({
        step: at(step, "name"),
        continueOnError: undefined,
      })
  })
})

describe("The boilerplate pins in test.yml", () => {
  const root = path.join(import.meta.dir, "..")
  const cli = at(
    JSON.parse(readFileSync(path.join(root, "resources/boilerplate.lock"), "utf8")),
    "cli",
  )
  /** Each platform resources/boilerplate.lock pins a CLI for. */
  const pinned = Object.keys(isRecord(cli) ? cli : {}).sort()

  it("are each fetched by a job, so a bad pin fails the pull request that makes it, not the release", () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "boilerplate-pins-"))
    try {
      const log = path.join(scratch, "just.log")
      const just = path.join(scratch, "just")
      writeFileSync(just, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "$JUST_LOG"\n`)
      chmodSync(just, 0o755)
      const failed: string[] = []
      const fetched: string[] = []
      const jobs = at(workflow, "jobs")
      for (const [name, job] of Object.entries(isRecord(jobs) ? jobs : {})) {
        const steps = at(job, "steps")
        for (const step of Array.isArray(steps) ? steps : []) {
          const command = at(step, "run")
          if (typeof command !== "string" || !/\bjust fetch-boilerplate\b/u.test(command)) continue
          rmSync(log, { force: true })
          // As the runner runs it: `just` records what it was asked, and jq is the runner's.
          const result = Bun.spawnSync(["bash", "-e", "-c", command], {
            cwd: root,
            env: { PATH: `${scratch}:${process.env.PATH ?? "/usr/bin:/bin"}`, JUST_LOG: log },
            stdout: "pipe",
            stderr: "pipe",
          })
          if (result.exitCode !== 0) failed.push(`${name}: ${result.stderr.toString()}`)
          const asked = existsSync(log) ? readFileSync(log, "utf8") : ""
          for (const line of asked.split("\n")) {
            const [recipe, os, arch] = line.split(" ")
            if (recipe !== "fetch-boilerplate") continue
            // With no os and arch it fetches the runner's: Linux on amd64.
            const host = at(job, "runs-on") === "ubuntu-latest" ? "linux-amd64" : "unknown"
            fetched.push(os === undefined ? host : `${os}-${arch}`)
          }
        }
      }
      expect(failed).toEqual([])
      expect([...new Set(fetched)].sort()).toEqual(pinned)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
    // Each fetching step is a bash process, about a second each on a loaded machine.
  }, 30_000)
})
