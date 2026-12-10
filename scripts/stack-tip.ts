/** It imports no package, so test.yml runs it before `bun install`. */

export interface OpenPullRequest {
  readonly number: number
  readonly headRefName: string
  readonly headRefOid: string
  readonly baseRefName: string
  readonly isCrossRepository: boolean
}

const PR_FIELDS = "number,headRefName,headRefOid,baseRefName,isCrossRepository"

export interface WorkflowRun {
  readonly databaseId: number
  readonly headBranch: string
  readonly headSha: string
}

const RUN_FIELDS = "databaseId,headBranch,headSha"

export const ROOTS: ReadonlySet<string> = new Set(["main"])

export interface RunJob {
  readonly name: string
  readonly status: string
}

/** GATE_JOBS holds the names of test.yml's Stack tip, Cancel the runs below and CI Summary jobs. */
const GATE_JOBS: ReadonlySet<string> = new Set(["Stack tip", "Cancel the runs below", "CI Summary"])

const RUN_STATUSES = ["queued", "in_progress", "waiting", "requested"] as const

const ACTIVE: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
])

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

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

export const parseJobs = (json: string): ReadonlyArray<RunJob> => {
  const value: unknown = JSON.parse(json)
  if (!isRecord(value) || !Array.isArray(value.jobs)) throw new Error("the jobs answer has no jobs")
  return value.jobs.map((item: unknown, index): RunJob => {
    if (isRecord(item) && typeof item.name === "string" && typeof item.status === "string")
      return { name: item.name, status: item.status }
    throw new Error(`the jobs answer's item ${index} has no name and status`)
  })
}

/** A fork's pull request is never a tip, as its run may not start. */
const basedOn = (prs: ReadonlyArray<OpenPullRequest>, branch: string) =>
  prs.filter((pr) => !pr.isCrossRepository && pr.baseRefName === branch)

export const tipsAbove = (
  prs: ReadonlyArray<OpenPullRequest>,
  branch: string,
): ReadonlyArray<OpenPullRequest> => {
  const tips: OpenPullRequest[] = []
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

export const coveredSentence = (repo: string, tips: ReadonlyArray<number>): string => {
  const checks = tips.map((tip) => `https://github.com/${repo}/pull/${tip}/checks`).join(" ")
  return tips.length === 1
    ? `Not the stack's tip: #${tips[0]}'s run covers this pull request. Check its result before merging: ${checks}`
    : `Not the stack's tip: the runs of ${tips.map((tip) => `#${tip}`).join(", ")} cover this pull request. Check their results before merging: ${checks}`
}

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

export const isTesting = (jobs: ReadonlyArray<RunJob>): boolean => {
  const gate = jobs.find((job) => job.name === "Stack tip")
  if (gate !== undefined && gate.status !== "completed") return false
  return jobs.some((job) => !GATE_JOBS.has(job.name) && ACTIVE.has(job.status))
}

export type Gh = (args: ReadonlyArray<string>) => string | undefined

export interface Report {
  readonly lines: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

const PR_LIMIT = 1000
const RUN_LIMIT = 200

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

const holdsCommit = (gh: Gh, repo: string, sha: string, head: string): boolean =>
  head === sha ||
  ["ahead", "identical"].includes(
    gh(["api", `repos/${repo}/compare/${sha}...${head}`, "--jq", ".status"])?.trim() ?? "",
  )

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
      warnings.push(`could not cancel run ${id} of #${pr.number}`)
    else lines.push(`cancelled run ${id} of #${pr.number}`)
  }
  return { lines, warnings }
}

const realGh: Gh = (args) => {
  const result = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode === 0) return result.stdout.toString()
  console.error(`gh ${args[0]} ${args[1] ?? ""} failed: ${result.stderr.toString().trim()}`)
  return undefined
}

const SHA = /^[0-9a-f]{40}$/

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
    // The runner reads workflow commands on stderr too, so stdout holds only GITHUB_OUTPUT lines.
    for (const warning of report.warnings) console.error(`::warning::${warning}`)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
