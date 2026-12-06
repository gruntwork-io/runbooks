import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ExecState, LogEntry } from "@/hooks/useApiExec"
import type { PlanSummary } from "@/lib/planSummary"
import { summarizePlanDir } from "../../../src/domain/exec/planSummary"
import {
  encodeOutputs,
  isSensitiveOutput,
  revealOutputs,
  sensitiveOutput,
} from "@/lib/outputValues"
import type { File } from "@/components/artifacts/code/FileTree"
import { fileChanges } from "@/lib/fileReview"
import {
  enteredValuesChanged,
  fileReviewChanged,
  parseSavedFileReview,
  parseSavedForm,
  pullRequestBranches,
  repositoryOf,
  restoreEnteredValues,
  restoreFileReview,
  restoreRun,
  runEnded,
  runStarted,
  savedFormValue,
} from "./sessionHistory"

const line = (n: number, text = `line ${n}`): LogEntry => ({
  line: text,
  timestamp: `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}.000Z`,
})

function execState(overrides: Partial<ExecState> = {}): ExecState {
  return {
    logs: [line(1), line(2)],
    status: "success",
    exitCode: 0,
    error: null,
    outputs: null,
    plan: null,
    logFilePath: "/tmp/runbooks/exec.log",
    ...overrides,
  }
}

/** The real plans and run report of a Terragrunt run --all plan. */
const PLAN_FIXTURES = join(__dirname, "../../../testdata/test-fixtures/terragrunt-plans")

/** A payload as the main process hands it back: through JSON. */
const stored = (payload: unknown): unknown => JSON.parse(JSON.stringify(payload))

describe("a saved form", () => {
  it("parses the values and whether the form was submitted", () => {
    const form = { values: { region: "us-east-1", count: 3, tags: ["a"] }, submitted: true }

    expect(parseSavedForm(stored(form))).toEqual(form)
  })

  it("is undefined for a payload of another shape", () => {
    for (const payload of [undefined, null, "form", { values: [] }, { values: {} }]) {
      expect(parseSavedForm(payload)).toBeUndefined()
    }
  })

  it("has a value only for a variable the form saved", () => {
    const saved = parseSavedForm({ values: { region: "", enabled: false }, submitted: false })

    expect(savedFormValue(saved, { name: "region" })).toBe("")
    expect(savedFormValue(saved, { name: "enabled" })).toBe(false)
    expect(savedFormValue(saved, { name: "missing" })).toBeUndefined()
    // A variable named after something every object inherits.
    expect(savedFormValue(saved, { name: "toString" })).toBeUndefined()
    expect(savedFormValue(undefined, { name: "region" })).toBeUndefined()
  })

  it("has no value for a locked variable, which starts from the runbook's value", () => {
    const saved = parseSavedForm({ values: { provider: "github" }, submitted: true })

    expect(savedFormValue(saved, { name: "provider", locked: true })).toBeUndefined()
    expect(savedFormValue(saved, { name: "provider", locked: false })).toBe("github")
  })

  it("parses the defaults the values were saved against", () => {
    const form = { values: { ref: "v0.6.0" }, submitted: true, defaults: { ref: "v0.6.0" } }

    expect(parseSavedForm(stored(form))).toEqual(form)
  })

  it("has no value for a variable still at the default it was saved against, so it takes the runbook's default now", () => {
    const saved = parseSavedForm({
      values: { ref: "v0.6.0", tags: ["a"], linked: "{{ .outputs.cfg.id }}" },
      submitted: true,
      defaults: { ref: "v0.6.0", tags: ["a"], linked: "{{ .outputs.cfg.id }}" },
    })

    expect(savedFormValue(saved, { name: "ref" })).toBeUndefined()
    expect(savedFormValue(saved, { name: "tags" })).toBeUndefined()
    // A linked value nobody changed follows whatever the runbook links it to now
    expect(savedFormValue(saved, { name: "linked" })).toBeUndefined()
  })

  it("keeps a value the user changed from the default it was saved against", () => {
    const saved = parseSavedForm({
      values: { ref: "v0.5.0", linked: "acme-{{ .outputs.cfg.id }}", count: 0 },
      submitted: true,
      defaults: { ref: "v0.6.0", linked: "{{ .outputs.cfg.id }}" },
    })

    expect(savedFormValue(saved, { name: "ref" })).toBe("v0.5.0")
    expect(savedFormValue(saved, { name: "linked" })).toBe("acme-{{ .outputs.cfg.id }}")
    // Saved with no default for it: kept as saved
    expect(savedFormValue(saved, { name: "count" })).toBe(0)
  })

  it("keeps every value of a form saved without its defaults, as older versions saved them", () => {
    const saved = parseSavedForm({ values: { ref: "v0.6.0" }, submitted: true })

    expect(savedFormValue(saved, { name: "ref" })).toBe("v0.6.0")
  })
})

describe("values entered in place of a form's chips", () => {
  it("come back as they were saved, by field", () => {
    const fields = {
      Repo: { linked: "{{ .Org }}/{{ .Name }}", entered: { "inputs.Org": "globex" } },
      Repos: { linked: ["github.com/{{ .Org }}/x"], entered: { "inputs.Org": "" } },
    }

    expect(restoreEnteredValues(stored(enteredValuesChanged(fields)))).toEqual(fields)
  })

  it("are none for a payload of another shape, such as a script block's overrides", () => {
    for (const payload of [
      undefined,
      null,
      { outputs: { fetch_pr: {} } },
      { fields: { Repo: { linked: "x", entered: { "inputs.Org": 1 } } } },
    ]) {
      expect(restoreEnteredValues(payload)).toEqual({})
    }
  })
})

describe("a saved run", () => {
  it("gives a block back the state its run ended in, with its log file", () => {
    const state = execState({
      status: "fail",
      exitCode: 2,
      error: { message: "boom", details: "it broke" },
    })

    expect(restoreRun(stored(runEnded(state)))).toEqual(state)
  })

  it("says the lines it left out were not saved when the run had no log file", () => {
    const logs = Array.from({ length: 502 }, (_, i) => line(i))

    const restored = restoreRun(stored(runEnded(execState({ logs, logFilePath: null }))))

    expect(restored?.logFilePath).toBeNull()
    expect(restored?.logs[0]?.line).toBe("[2 earlier lines were not saved with the session]")
  })

  it("keeps a sensitive output's value, and gives it back wrapped", () => {
    const state = execState({ outputs: { user: "me", token: sensitiveOutput("s3cret") } })

    const restored = restoreRun(stored(runEnded(state)))

    const outputs = restored?.outputs ?? {}
    expect(outputs.user).toBe("me")
    expect(isSensitiveOutput(outputs.token!)).toBe(true)
    expect(revealOutputs(outputs)).toEqual({ user: "me", token: "s3cret" })
  })

  it("keeps the plan's summary", () => {
    const counts = { add: 1, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }
    const plan: PlanSummary = {
      totals: counts,
      units: [
        {
          name: "app",
          planned: true,
          counts,
          resources: [
            {
              address: "a.b",
              action: "create",
              attributes: [{ path: "name", after: '"x"' }],
            },
          ],
          outputs: [],
          result: "succeeded",
        },
      ],
    }

    expect(restoreRun(stored(runEnded(execState({ plan }))))?.plan).toEqual(plan)
  })

  it("keeps every field the summarizer writes for a real Terragrunt plan", () => {
    // The saved schema strips a key it doesn't list, so a field added to the
    // summary but not to the schema would vanish when a session is restored.
    const plan = summarizePlanDir(
      [
        "report.json",
        ...["dev", "prod", "staging"].map((s) => `subscriptions/${s}/tfplan.json`),
      ].map((relativePath) => ({
        relativePath,
        content: { json: JSON.parse(readFileSync(join(PLAN_FIXTURES, relativePath), "utf8")) },
      })),
    )!
    expect(JSON.stringify(plan)).toContain('"actionReason":"delete_because_count_index"')

    expect(restoreRun(stored(runEnded(execState({ plan }))))?.plan).toEqual(plan)
  })

  it("keeps every optional field of a plan's summary", () => {
    const counts = { add: 0, change: 1, destroy: 1, replace: 1, import: 1, forget: 0, move: 1 }
    const plan: PlanSummary = {
      totals: counts,
      units: [
        {
          name: "live/app",
          planned: true,
          errored: true,
          counts,
          resources: [
            {
              address: "a.legacy[0]",
              action: "delete",
              actionReason: "delete_because_count_index",
              attributes: [],
            },
            {
              address: "a.identity",
              action: "replace",
              actionReason: "replace_because_cannot_update",
              createBeforeDestroy: true,
              attributes: [
                {
                  path: "location",
                  before: '"eastus"',
                  after: '"westus2"',
                  forcesReplacement: true,
                },
                { path: "id", before: '"1"', unknownAfter: true },
                { path: "policy", before: '…"a"…', after: '…"b"…', changesPastCut: true },
                { path: "secret", sensitive: true },
                { path: "config", nullSide: "before", forcesReplacement: true },
                { path: "config.size", after: "2" },
                { path: "legacy", nullSide: "after" },
                { path: "legacy.env", before: '"dev"' },
              ],
              unchangedAttributes: 2,
              omittedAttributes: 3,
            },
            {
              address: "a.renamed",
              action: "update",
              previousAddress: "a.old",
              importing: true,
              attributes: [{ path: "name", before: '"a"', after: '"b"' }],
            },
          ],
          omittedResources: 4,
          outputs: [{ name: "id", action: "update" }],
          result: "failed",
          reason: "run error",
          cause: "exit status 1",
        },
        {
          name: "live/broken",
          planned: false,
          error: "The file isn't valid JSON.",
          counts: { ...counts, change: 0, destroy: 0, replace: 0, import: 0, move: 0 },
          resources: [],
          outputs: [],
        },
      ],
    }

    expect(restoreRun(stored(runEnded(execState({ plan }))))?.plan).toEqual(plan)
  })

  it("leaves out a plan's summary too large to keep", () => {
    const counts = { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }
    const unit = { name: "x".repeat(1024), planned: true, counts, resources: [], outputs: [] }
    const plan: PlanSummary = { totals: counts, units: Array.from({ length: 200 }, () => unit) }

    expect(restoreRun(stored(runEnded(execState({ plan }))))?.plan).toBeNull()
  })

  it("saves a stopped run as not run, with the logs it left", () => {
    const stopped = execState({
      status: "pending",
      exitCode: null,
      logs: [line(1), line(2, "Execution cancelled by user")],
    })

    expect(restoreRun(stored(runEnded(stopped)))).toMatchObject({
      status: "pending",
      logs: stopped.logs,
    })
  })

  it("saves a run whose state still says running as not run", () => {
    expect(runEnded(execState({ status: "running", exitCode: null })).status).toBe("pending")
  })

  it("saves and gives back a run that logged nothing", () => {
    const saved = runEnded(execState({ logs: [] }))

    expect(saved).toMatchObject({ logs: [], omittedLogLines: 0 })
    expect(restoreRun(stored(saved))?.logs).toEqual([])
  })

  it("says one earlier line was left out of a 501-line log", () => {
    const logs = Array.from({ length: 501 }, (_, i) => line(i))

    const restored = restoreRun(stored(runEnded(execState({ logs }))))

    expect(restored?.logs[0]?.line).toBe("[1 earlier line is only in the full log file]")
  })

  it("keeps the newest 500 lines of a longer log, and says how many it left out", () => {
    const logs = Array.from({ length: 502 }, (_, i) => line(i))

    const restored = restoreRun(stored(runEnded(execState({ logs }))))

    expect(restored?.logs).toHaveLength(501)
    expect(restored?.logs[0]).toEqual({
      line: "[2 earlier lines are only in the full log file]",
      timestamp: logs[2]!.timestamp,
    })
    expect(restored?.logs.slice(1)).toEqual(logs.slice(2))
  })

  it("keeps at most 64 KiB of log text, newest lines first", () => {
    const long = "x".repeat(40 * 1024)
    const logs = [line(1, long), line(2, long), line(3, "the end")]

    const restored = restoreRun(stored(runEnded(execState({ logs }))))

    expect(restored?.logs.map((entry) => entry.line)).toEqual([
      "[1 earlier line is only in the full log file]",
      long,
      "the end",
    ])
  })

  it("keeps the end of a last line that is longer than 64 KiB on its own", () => {
    const logs = [line(1), line(2, `${"x".repeat(70 * 1024)}the end`)]

    const restored = restoreRun(stored(runEnded(execState({ logs }))))

    expect(restored?.logs).toHaveLength(2)
    expect(restored?.logs[0]?.line).toBe("[1 earlier line is only in the full log file]")
    expect(restored?.logs[1]?.line).toHaveLength(64 * 1024)
    expect(restored?.logs[1]?.line.endsWith("xthe end")).toBe(true)
  })

  it("leaves out outputs too large for an event, and says so on the block", () => {
    const state = execState({ outputs: { plan: "p".repeat(600 * 1024), id: "42" } })

    const event = runEnded(state)
    // Within what the main process accepts, so the run is saved as ended.
    expect(JSON.stringify(event).length).toBeLessThan(1024 * 1024)
    const restored = restoreRun(stored(event))

    expect(restored).toMatchObject({ status: "success", exitCode: 0, outputs: null })
    expect(restored?.error?.message).toBe("The outputs of this run were not saved with the session")
    expect(restored?.error?.details).toContain("Run the block again")
  })

  it("keeps outputs of exactly 512 KiB of JSON", () => {
    const empty = JSON.stringify(encodeOutputs({ plan: "" })).length
    const outputs = { plan: "p".repeat(512 * 1024 - empty) }

    const restored = restoreRun(stored(runEnded(execState({ outputs }))))

    expect(restored?.outputs).toEqual(outputs)
    expect(restored?.error).toBeNull()
  })

  it("keeps lines that come to exactly 64 KiB of log text", () => {
    const half = "x".repeat(32 * 1024)
    const logs = [line(1, "dropped"), line(2, half), line(3, half)]

    const restored = restoreRun(stored(runEnded(execState({ logs }))))

    expect(restored?.logs.map((entry) => entry.line)).toEqual([
      "[1 earlier line is only in the full log file]",
      half,
      half,
    ])
  })

  it("keeps empty lines before a last line of exactly 64 KiB", () => {
    const full = "x".repeat(64 * 1024)
    const logs = [line(1, ""), line(2, full)]

    expect(restoreRun(stored(runEnded(execState({ logs }))))?.logs).toEqual(logs)
  })

  it("gives back a saved run that left out lines it no longer has", () => {
    const payload = { ...(stored(runEnded(execState({ logs: [] }))) as object), omittedLogLines: 3 }

    expect(restoreRun(payload)?.logs).toEqual([])
  })

  it("leaves a block whose run never ended not run, with an error that says so", () => {
    const restored = restoreRun(stored(runStarted()))

    expect(restored).toMatchObject({ status: "pending", exitCode: null, outputs: null, logs: [] })
    expect(restored?.error?.message).toBe("The last run of this block did not finish")
    expect(restored?.error?.details).toContain("How far it got is not known.")
  })

  it("is undefined for a payload of another shape", () => {
    for (const payload of [undefined, {}, { status: "done" }, { status: "success" }]) {
      expect(restoreRun(payload)).toBeUndefined()
    }
  })
})

describe("the generated files left to review", () => {
  const files = (contents: Record<string, string>) =>
    new Map(
      Object.entries(contents).map(([path, content]): [string, File] => [
        path,
        { name: path, path, content, language: "hcl", size: content.length },
      ]),
    )

  /** Save what is left to review, and restore it from the saved event. */
  const roundTrip = (
    before: Map<string, File>,
    reviewed: Map<string, string | null>,
    after = before,
  ) => {
    const saved = parseSavedFileReview(
      stored(fileReviewChanged(fileChanges(before, reviewed), reviewed)),
    )
    return restoreFileReview(saved, after)
  }

  it("gives back what the user reviewed of each changed file, and every other file as reviewed", () => {
    const now = files({ "main.tf": "b\n", "new.tf": "n\n", "same.tf": "s\n" })
    const reviewed = new Map([
      ["main.tf", "a\n"],
      ["same.tf", "s\n"],
    ])

    expect(roundTrip(now, reviewed)).toEqual(reviewed)
  })

  it("skips the files that are gone since", () => {
    const now = files({ "main.tf": "b\n" })
    const restored = roundTrip(now, new Map([["main.tf", "a\n"]]), files({ "other.tf": "o\n" }))
    expect(restored).toEqual(new Map([["other.tf", "o\n"]]))
  })

  it("keeps a modified file without what it was once the reviewed contents pass 512 KiB of JSON", () => {
    const big = "x".repeat(400 * 1024)
    const now = files({ "a.tf": "a\n", "b.tf": "b\n" })
    const reviewed = new Map([
      ["a.tf", big],
      ["b.tf", big],
    ])

    const event = fileReviewChanged(fileChanges(now, reviewed), reviewed)
    expect(event.files).toEqual([
      { path: "a.tf", status: "modified", reviewed: big },
      { path: "b.tf", status: "modified" },
    ])
    // Still modified, but which of its lines is not known.
    expect(restoreFileReview(event, now).get("b.tf")).toBeNull()
  })

  it("starts with every file reviewed when there is no event, or one of another shape", () => {
    const now = files({ "main.tf": "m\n" })
    expect(restoreFileReview(undefined, now)).toEqual(new Map([["main.tf", "m\n"]]))
    expect(parseSavedFileReview({ files: [{ path: "main.tf", status: "gone" }] })).toBeUndefined()
  })
})

describe("pullRequestBranches", () => {
  const created = (prUrl: string, branchName: string) => ({
    status: "created",
    result: { prUrl, prNumber: 1, branchName },
    outputs: {},
  })

  it("names the branches of this repository's requests, opened or set aside", () => {
    expect(
      pullRequestBranches(
        [
          created("https://github.com/Acme/Infra/pull/88", "runbook/1"),
          {
            status: "none",
            prUrl: "https://github.com/acme/infra/pull/80",
            branchName: "runbook/0",
          },
          created("https://github.com/acme/app/pull/3", "runbook/2"),
          { status: "none" },
          "junk",
        ],
        "git@github.com:acme/infra.git",
      ),
    ).toEqual(["runbook/1", "runbook/0"])
  })

  it("reads HTTPS and SSH clone URLs and GitLab merge requests alike", () => {
    expect(repositoryOf("https://github.com/acme/infra.git")).toBe("github.com/acme/infra")
    expect(repositoryOf("ssh://git@github.com/acme/infra")).toBe("github.com/acme/infra")
    expect(repositoryOf("https://gitlab.com/group/sub/proj/-/merge_requests/4")).toBe(
      "gitlab.com/group/sub/proj",
    )
    expect(repositoryOf("git@gitlab.com:group/sub/proj.git")).toBe("gitlab.com/group/sub/proj")
    // An SSH port belongs to SSH, not to the repository's web address.
    const mr = repositoryOf("https://gitlab.corp/g/p/-/merge_requests/1")
    expect(repositoryOf("ssh://git@gitlab.corp:2222/g/p.git")).toBe(mr)
    expect(repositoryOf("[git@gitlab.corp:2222]:g/p.git")).toBe(mr)
    expect(pullRequestBranches([created("https://github.com/acme/infra/pull/1", "b")], "")).toEqual(
      [],
    )
  })
})
