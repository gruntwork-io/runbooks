/**
 * Which of test.yml's runs test, on a stack of pull requests. A stack's
 * tip, an open pull request of this repository that no other is based on,
 * runs the tests: once the stack is restacked, its tree holds each pull
 * request below it. A pull request below passes on its tip's run, and the
 * tip cancels each run below it that is still testing, so a stack holds
 * one run's runners at a time.
 *
 * It imports no package, so test.yml runs it before `bun install`.
 *
 *   bun scripts/stack-tip.ts decide <repo> <head ref> <head sha>
 *     prints `run=true`, or `run=false` and `covered-by=<sentence>`, as
 *     GITHUB_OUTPUT lines
 *   bun scripts/stack-tip.ts cancel-below <repo> <workflow> <base ref> [--dry-run]
 *     cancels each run of <workflow> below <base ref> that is testing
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

/** A job of a run, as the REST API's jobs list gives it. */
export interface RunJob {
  readonly name: string
  readonly status: string
}

/** test.yml's jobs that decide, cancel or sum up: every other job is a test. */
const GATE_JOBS: ReadonlySet<string> = new Set(["Stack tip", "Cancel the runs below", "CI Summary"])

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
 * run tests it. A tip not yet restacked onto it doesn't.
 */
export const decide = (
  prs: ReadonlyArray<OpenPullRequest>,
  head: string,
  holds: (tip: OpenPullRequest) => boolean,
): Decision => {
  const covering = tipsAbove(prs, head).filter(holds)
  return covering.length === 0
    ? { run: true }
    : { run: false, coveredBy: covering.map((tip) => tip.number) }
}

/** What CI Summary says of a pull request whose run didn't test. */
export const coveredSentence = (tips: ReadonlyArray<number>): string =>
  tips.length === 1
    ? `Not the stack's tip: #${tips[0]}'s run covers this pull request.`
    : `Not the stack's tip: the runs of ${tips.map((tip) => `#${tip}`).join(", ")} cover this pull request.`

/** The pull requests below `base`, nearest first: the one whose head it is, the one that one is based on, and on down. */
export const below = (
  prs: ReadonlyArray<OpenPullRequest>,
  base: string,
): ReadonlyArray<OpenPullRequest> => {
  const chain: OpenPullRequest[] = []
  const seen = new Set<string>()
  for (let branch = base; !seen.has(branch);) {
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

/** `gh` with `args`: its output, or undefined when it fails. */
const gh = (args: ReadonlyArray<string>): string | undefined => {
  const result = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode === 0) return result.stdout.toString()
  console.error(`gh ${args[0]} ${args[1] ?? ""} failed: ${result.stderr.toString().trim()}`)
  return undefined
}

const openPullRequests = (repo: string): ReadonlyArray<OpenPullRequest> => {
  const listed = gh([
    "pr",
    "list",
    "-R",
    repo,
    "--state",
    "open",
    "--limit",
    "1000",
    "--json",
    PR_FIELDS,
  ])
  if (listed === undefined) throw new Error("could not list the open pull requests")
  return parsePullRequests(listed)
}

/** Whether `tip`'s head holds `sha`: GitHub's compare of the two says ahead or identical. */
const holdsCommit = (repo: string, sha: string) => (tip: OpenPullRequest) =>
  tip.headRefOid === sha ||
  ["ahead", "identical"].includes(
    gh(["api", `repos/${repo}/compare/${sha}...${tip.headRefOid}`, "--jq", ".status"])?.trim() ??
      "",
  )

const runDecide = (repo: string, head: string, sha: string) => {
  const decision = decide(openPullRequests(repo), head, holdsCommit(repo, sha))
  console.log(`run=${decision.run}`)
  if (!decision.run) console.log(`covered-by=${coveredSentence(decision.coveredBy)}`)
}

const runCancelBelow = (repo: string, workflow: string, base: string, dryRun: boolean) => {
  const chain = below(openPullRequests(repo), base)
  const byBranch = new Map(chain.map((pr) => [pr.headRefName, pr]))
  console.log(
    `${chain.length} pull request(s) below: ${chain.map((pr) => `#${pr.number}`).join(" ")}`,
  )
  const runs = new Map<number, OpenPullRequest>()
  for (const status of ["queued", "in_progress", "waiting", "requested"]) {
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
      "200",
      "--json",
      "databaseId,headBranch",
      "--jq",
      '.[] | "\\(.databaseId) \\(.headBranch)"',
    ])
    for (const line of (listed ?? "").split("\n")) {
      const [id, branch] = line.split(" ")
      const pr = branch === undefined ? undefined : byBranch.get(branch)
      if (id !== undefined && pr !== undefined) runs.set(Number(id), pr)
    }
  }
  for (const [id, pr] of runs) {
    const jobs = gh(["api", `repos/${repo}/actions/runs/${id}/jobs`])
    if (jobs === undefined || !isTesting(parseJobs(jobs))) continue
    if (dryRun) console.log(`would cancel run ${id} of #${pr.number}`)
    else if (gh(["run", "cancel", "-R", repo, String(id)]) === undefined)
      // A fork's token can't cancel; test.yml doesn't ask it to, and a refusal fails nothing.
      console.log(`::warning::could not cancel run ${id} of #${pr.number}`)
    else console.log(`cancelled run ${id} of #${pr.number}`)
  }
}

/** Runs the command `args` name; false when they name none. */
const run = (args: ReadonlyArray<string>): boolean => {
  const [command, repo, second, third, flag, ...extra] = args
  if (repo === undefined || second === undefined || third === undefined || extra.length > 0)
    return false
  if (command === "decide" && flag === undefined) runDecide(repo, second, third)
  else if (command === "cancel-below" && (flag === undefined || flag === "--dry-run"))
    runCancelBelow(repo, second, third, flag !== undefined)
  else return false
  return true
}

if (import.meta.main) {
  try {
    if (!run(process.argv.slice(2))) {
      console.error(
        "usage: bun scripts/stack-tip.ts decide <repo> <head ref> <head sha>\n" +
          "       bun scripts/stack-tip.ts cancel-below <repo> <workflow> <base ref> [--dry-run]",
      )
      process.exit(2)
    }
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
