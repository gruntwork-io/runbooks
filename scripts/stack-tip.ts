/**
 * Which of test.yml's runs test, on a stack of pull requests. A stack's
 * tip, an open pull request of this repository that no other is based on,
 * runs the tests: once the stack is restacked, its tree holds each pull
 * request below it. A pull request below passes on its tip's run, and the
 * tip cancels each run below it that is still testing a head the tip's
 * head holds, so a stack holds one run's runners at a time.
 *
 * It imports no package, so test.yml runs it before `bun install`.
 *
 *   bun scripts/stack-tip.ts decide <repo> <head ref> <head sha>
 *     prints `run=true`, or `run=false` and `covered-by=<sentence>`, as
 *     GITHUB_OUTPUT lines
 *   bun scripts/stack-tip.ts cancel-below <repo> <workflow> <base ref> <head sha> [--dry-run]
 *     cancels each run of <workflow> below <base ref> that is testing a
 *     commit <head sha>, the tip's head, holds
 */

/** An open pull request, as `gh pr list --json` gives the fields `PR_FIELDS` names. */
export interface OpenPullRequest {
  readonly number: number
  readonly headRefName: string
  readonly headRefOid: string
  readonly baseRefName: string
  readonly isCrossRepository: boolean
}

const PR_FIELDS = "number,headRefName,headRefOid,baseRefName,isCrossRepository"

/** A run of the workflow, as `gh run list --json` gives the fields `RUN_FIELDS` names. */
export interface WorkflowRun {
  readonly databaseId: number
  readonly headBranch: string
  readonly headSha: string
}

const RUN_FIELDS = "databaseId,headBranch,headSha"

/**
 * test.yml's push branches (`on.push.branches`), the roots every stack sits
 * on: a pull request whose head is one always tests, and none is below one.
 */
export const ROOTS: ReadonlySet<string> = new Set(["main", "rebuild/main"])

/** A job of a run, as the REST API's jobs list gives it. */
export interface RunJob {
  readonly name: string
  readonly status: string
}

/** test.yml's jobs that decide, cancel or sum up: every other job is a test. */
const GATE_JOBS: ReadonlySet<string> = new Set(["Stack tip", "Cancel the runs below", "CI Summary"])

/** The statuses cancel-below lists runs by: those of a run that may still test. */
const RUN_STATUSES = ["queued", "in_progress", "waiting", "requested"] as const

/** A run's statuses before it completes. */
const ACTIVE: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
])

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `json` as gh's list of open pull requests; throws naming the first item that isn't one. */
export const parsePullRequests = (json: string): ReadonlyArray<OpenPullRequest> => {
  const value: unknown = JSON.parse(json)
  if (!Array.isArray(value)) throw new Error("gh pr list gave no list")
  return value.map((item: unknown, index): OpenPullRequest => {
    if (
      isRecord(item) &&
      typeof item.number === "number" &&
      typeof item.headRefName === "string" &&
      typeof item.headRefOid === "string" &&
      typeof item.baseRefName === "string" &&
      typeof item.isCrossRepository === "boolean"
    )
      return {
        number: item.number,
        headRefName: item.headRefName,
        headRefOid: item.headRefOid,
        baseRefName: item.baseRefName,
        isCrossRepository: item.isCrossRepository,
      }
    throw new Error(`gh pr list's item ${index} is not a pull request with ${PR_FIELDS}`)
  })
}

/** `json` as gh's list of runs; throws naming the first item that isn't one. */
export const parseRuns = (json: string): ReadonlyArray<WorkflowRun> => {
  const value: unknown = JSON.parse(json)
  if (!Array.isArray(value)) throw new Error("gh run list gave no list")
  return value.map((item: unknown, index): WorkflowRun => {
    if (
      isRecord(item) &&
      typeof item.databaseId === "number" &&
      typeof item.headBranch === "string" &&
      typeof item.headSha === "string"
    )
      return { databaseId: item.databaseId, headBranch: item.headBranch, headSha: item.headSha }
    throw new Error(`gh run list's item ${index} is not a run with ${RUN_FIELDS}`)
  })
}

/** `json` as the REST API's jobs of a run; throws naming the first item that isn't one. */
export const parseJobs = (json: string): ReadonlyArray<RunJob> => {
  const value: unknown = JSON.parse(json)
  if (!isRecord(value) || !Array.isArray(value.jobs)) throw new Error("the jobs answer has no jobs")
  return value.jobs.map((item: unknown, index): RunJob => {
    if (isRecord(item) && typeof item.name === "string" && typeof item.status === "string")
      return { name: item.name, status: item.status }
    throw new Error(`the jobs answer's item ${index} has no name and status`)
  })
}

/** This repository's open pull requests based on `branch`: a fork's can't be its tip, as its run may not start. */
const basedOn = (prs: ReadonlyArray<OpenPullRequest>, branch: string) =>
  prs.filter((pr) => !pr.isCrossRepository && pr.baseRefName === branch)

/** The tips above `branch`: each pull request above it that none is based on, lowest number first. */
export const tipsAbove = (
  prs: ReadonlyArray<OpenPullRequest>,
  branch: string,
): ReadonlyArray<OpenPullRequest> => {
  const tips: OpenPullRequest[] = []
  // A branch is walked once, so a cycle of bases ends.
  const seen = new Set([branch])
  const next = [...basedOn(prs, branch)]
  for (let pr = next.pop(); pr !== undefined; pr = next.pop()) {
    if (seen.has(pr.headRefName)) continue
    seen.add(pr.headRefName)
    const above = basedOn(prs, pr.headRefName)
    if (above.length === 0) tips.push(pr)
    else next.push(...above)
  }
  return tips.sort((a, b) => a.number - b.number)
}

export type Decision =
  | { readonly run: true }
  | { readonly run: false; readonly coveredBy: ReadonlyArray<number> }

/**
 * Whether the run of the pull request whose head is `head` tests. It
 * doesn't when a tip above it holds its head commit (`holds`): that tip's
 * run tests it. A tip not yet restacked onto it doesn't, and a root's own
 * pull request, such as the cutover of rebuild/main into main, always tests.
 */
export const decide = (
  prs: ReadonlyArray<OpenPullRequest>,
  head: string,
  holds: (tip: OpenPullRequest) => boolean,
): Decision => {
  if (ROOTS.has(head)) return { run: true }
  const covering = tipsAbove(prs, head).filter(holds)
  return covering.length === 0
    ? { run: true }
    : { run: false, coveredBy: covering.map((tip) => tip.number) }
}

/**
 * What CI Summary says of a pull request whose run didn't test. Its check
 * is green whatever the tips' runs conclude, so it links their checks.
 */
export const coveredSentence = (repo: string, tips: ReadonlyArray<number>): string => {
  const checks = tips.map((tip) => `https://github.com/${repo}/pull/${tip}/checks`).join(" ")
  return tips.length === 1
    ? `Not the stack's tip: #${tips[0]}'s run covers this pull request. Check its result before merging: ${checks}`
    : `Not the stack's tip: the runs of ${tips.map((tip) => `#${tip}`).join(", ")} cover this pull request. Check their results before merging: ${checks}`
}

/** The pull requests below `base`, nearest first: the one whose head it is, the one that one is based on, and on down to a root. */
export const below = (
  prs: ReadonlyArray<OpenPullRequest>,
  base: string,
): ReadonlyArray<OpenPullRequest> => {
  const chain: OpenPullRequest[] = []
  const seen = new Set<string>()
  for (let branch = base; !ROOTS.has(branch) && !seen.has(branch);) {
    seen.add(branch)
    const pr = prs.find((p) => !p.isCrossRepository && p.headRefName === branch)
    if (pr === undefined) break
    chain.push(pr)
    branch = pr.baseRefName
  }
  return chain
}

/**
 * Whether a run is testing: a test job of it is queued or running. A run
 * that decided not to test is left alone, as is one still deciding. One
 * with no Stack tip job is from before it, and always tested.
 */
export const isTesting = (jobs: ReadonlyArray<RunJob>): boolean => {
  const gate = jobs.find((job) => job.name === "Stack tip")
  if (gate !== undefined && gate.status !== "completed") return false
  return jobs.some((job) => !GATE_JOBS.has(job.name) && ACTIVE.has(job.status))
}

/** gh with `args`: its output, or undefined when it fails. main passes the real one; tests pass a fake. */
export type Gh = (args: ReadonlyArray<string>) => string | undefined

/** What a command did: `lines` for stdout, `warnings` for the run's log. */
export interface Report {
  readonly lines: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

/**
 * gh's --limit on the open pull requests, and on the runs of each status.
 * A list cut short leaves out a tip above or a run below, and either way
 * more runs test, so reaching one is a warning.
 */
const PR_LIMIT = 1000
const RUN_LIMIT = 200

/** A warning when gh's list `what` returned `count` items, its `limit`. */
const atLimit = (what: string, count: number, limit: number): ReadonlyArray<string> =>
  count < limit ? [] : [`${what} returned ${count}, its --limit: any past it are left out`]

const openPullRequests = (
  gh: Gh,
  repo: string,
): { readonly prs: ReadonlyArray<OpenPullRequest>; readonly warnings: ReadonlyArray<string> } => {
  const listed = gh([
    "pr",
    "list",
    "-R",
    repo,
    "--state",
    "open",
    "--limit",
    String(PR_LIMIT),
    "--json",
    PR_FIELDS,
  ])
  if (listed === undefined) throw new Error("could not list the open pull requests")
  const prs = parsePullRequests(listed)
  return { prs, warnings: atLimit("gh pr list", prs.length, PR_LIMIT) }
}

/** Whether the commit `head` holds `sha`: GitHub's compare of the two says ahead or identical. */
const holdsCommit = (gh: Gh, repo: string, sha: string, head: string): boolean =>
  head === sha ||
  ["ahead", "identical"].includes(
    gh(["api", `repos/${repo}/compare/${sha}...${head}`, "--jq", ".status"])?.trim() ?? "",
  )

/** `decide` for the pull request whose head is `head` at `sha`: its GITHUB_OUTPUT lines. */
export const runDecide = (gh: Gh, repo: string, head: string, sha: string): Report => {
  const { prs, warnings } = openPullRequests(gh, repo)
  const decision = decide(prs, head, (tip) => holdsCommit(gh, repo, sha, tip.headRefOid))
  return {
    lines: decision.run
      ? ["run=true"]
      : ["run=false", `covered-by=${coveredSentence(repo, decision.coveredBy)}`],
    warnings,
  }
}

/**
 * Cancels each run of `workflow` below `base` that is testing a commit
 * `tipSha` holds, or with `dryRun` says it would. A run of a head the tip
 * doesn't hold (pushed alone, or a fork's of the same branch name) is the
 * only run testing that head, and is left.
 */
export const runCancelBelow = (
  gh: Gh,
  repo: string,
  workflow: string,
  base: string,
  tipSha: string,
  dryRun: boolean,
): Report => {
  const { prs, warnings: prWarnings } = openPullRequests(gh, repo)
  const chain = below(prs, base)
  const byBranch = new Map(chain.map((pr) => [pr.headRefName, pr]))
  const lines = [
    `${chain.length} pull request(s) below: ${chain.map((pr) => `#${pr.number}`).join(" ")}`,
  ]
  const warnings = [...prWarnings]
  const runs = new Map<number, { readonly run: WorkflowRun; readonly pr: OpenPullRequest }>()
  for (const status of RUN_STATUSES) {
    const listed = gh([
      "run",
      "list",
      "-R",
      repo,
      "--workflow",
      workflow,
      "--event",
      "pull_request",
      "--status",
      status,
      "--limit",
      String(RUN_LIMIT),
      "--json",
      RUN_FIELDS,
    ])
    const found = listed === undefined ? [] : parseRuns(listed)
    warnings.push(...atLimit(`gh run list --status ${status}`, found.length, RUN_LIMIT))
    for (const run of found) {
      const pr = byBranch.get(run.headBranch)
      if (pr !== undefined) runs.set(run.databaseId, { run, pr })
    }
  }
  for (const [id, { run, pr }] of runs) {
    const jobs = gh(["api", `repos/${repo}/actions/runs/${id}/jobs`])
    if (jobs === undefined || !isTesting(parseJobs(jobs))) continue
    if (!holdsCommit(gh, repo, run.headSha, tipSha))
      lines.push(`left run ${id} of #${pr.number}: this tip's head does not hold ${run.headSha}`)
    else if (dryRun) lines.push(`would cancel run ${id} of #${pr.number}`)
    else if (gh(["run", "cancel", "-R", repo, String(id)]) === undefined)
      // A fork's token can't cancel; test.yml doesn't ask it to, and a refusal fails nothing.
      warnings.push(`could not cancel run ${id} of #${pr.number}`)
    else lines.push(`cancelled run ${id} of #${pr.number}`)
  }
  return { lines, warnings }
}

/** The real gh: its output, or undefined when it fails, with gh's error on stderr. */
const realGh: Gh = (args) => {
  const result = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode === 0) return result.stdout.toString()
  console.error(`gh ${args[0]} ${args[1] ?? ""} failed: ${result.stderr.toString().trim()}`)
  return undefined
}

/** A full commit sha, so a flag in a sha's place is refused rather than taken for one. */
const SHA = /^[0-9a-f]{40}$/

/** Runs the command `args` name; undefined when they name none. */
const run = (args: ReadonlyArray<string>): Report | undefined => {
  const [command, repo, ...rest] = args
  if (repo === undefined) return undefined
  if (command === "decide") {
    const [head, sha, ...extra] = rest
    if (head === undefined || sha === undefined || !SHA.test(sha) || extra.length > 0)
      return undefined
    return runDecide(realGh, repo, head, sha)
  }
  if (command === "cancel-below") {
    const [workflow, base, sha, flag, ...extra] = rest
    if (workflow === undefined || base === undefined || sha === undefined || !SHA.test(sha))
      return undefined
    if (extra.length > 0 || (flag !== undefined && flag !== "--dry-run")) return undefined
    return runCancelBelow(realGh, repo, workflow, base, sha, flag !== undefined)
  }
  return undefined
}

if (import.meta.main) {
  try {
    const report = run(process.argv.slice(2))
    if (report === undefined) {
      console.error(
        "usage: bun scripts/stack-tip.ts decide <repo> <head ref> <head sha>\n" +
          "       bun scripts/stack-tip.ts cancel-below <repo> <workflow> <base ref> <head sha> [--dry-run]",
      )
      process.exit(2)
    }
    for (const line of report.lines) console.log(line)
    // The runner reads workflow commands on stderr too, and stdout stays GITHUB_OUTPUT lines.
    for (const warning of report.warnings) console.error(`::warning::${warning}`)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
