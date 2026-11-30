import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  below,
  coveredSentence,
  decide,
  type Gh,
  isTesting,
  type OpenPullRequest,
  parseJobs,
  parsePullRequests,
  parseRuns,
  ROOTS,
  type RunJob,
  runCancelBelow,
  runDecide,
  tipsAbove,
} from "./stack-tip.ts"

const pr = (
  number: number,
  head: string,
  base: string,
  isCrossRepository = false,
): OpenPullRequest => ({
  number,
  headRefName: head,
  headRefOid: `sha-${head}`,
  baseRefName: base,
  isCrossRepository,
})

// rebuild/main <- a (#1) <- b (#2) <- c (#3), and d (#4) off rebuild/main on its own.
const A = pr(1, "a", "rebuild/main")
const STACK = [A, pr(2, "b", "a"), pr(3, "c", "b"), pr(4, "d", "rebuild/main")]
const always = () => true
const numbers = (prs: ReadonlyArray<OpenPullRequest>) => prs.map((p) => p.number)

describe("decide", () => {
  it("tests the stack's tip", () => {
    expect(decide(STACK, "c", always)).toEqual({ run: true })
  })

  it("leaves a pull request in the middle to the tip's run", () => {
    expect(decide(STACK, "b", always)).toEqual({ run: false, coveredBy: [3] })
  })

  it("leaves the bottom pull request to the tip's run", () => {
    expect(decide(STACK, "a", always)).toEqual({ run: false, coveredBy: [3] })
  })

  it("tests a pull request off rebuild/main that none is based on", () => {
    expect(decide(STACK, "d", always)).toEqual({ run: true })
  })

  it("tests a pull request whose tip doesn't hold its head yet, as when it was pushed alone", () => {
    expect(decide(STACK, "a", (tip) => tip.number !== 3)).toEqual({ run: true })
  })

  it("asks whether each tip holds the head, and is covered by those that do", () => {
    // b has two pull requests on it: c, and e on its own.
    const tree = [...STACK, pr(5, "e", "b")]
    const asked: number[] = []
    const holds = (tip: OpenPullRequest) => {
      asked.push(tip.number)
      return tip.number === 5
    }
    expect(decide(tree, "a", holds)).toEqual({ run: false, coveredBy: [5] })
    expect(asked.sort((a, b) => a - b)).toEqual([3, 5])
  })

  it("tests a pull request whose stack above it a closed pull request broke", () => {
    // x <- y (closed, so not listed) <- z: z is based on y's branch, not x's.
    const broken = [pr(10, "x", "rebuild/main"), pr(12, "z", "y")]
    expect(decide(broken, "x", always)).toEqual({ run: true })
    expect(decide(broken, "z", always)).toEqual({ run: true })
  })

  it("does not count a fork's pull request as a tip: its run may not start", () => {
    expect(decide([...STACK, pr(6, "c", "c", true)], "c", always)).toEqual({ run: true })
    expect(decide([...STACK, pr(7, "f", "c", true)], "b", always)).toEqual({
      run: false,
      coveredBy: [3],
    })
  })
})

describe("tipsAbove", () => {
  it("gives each tip of a tree, lowest number first", () => {
    const tree = [...STACK, pr(9, "g", "b"), pr(8, "h", "a")]
    expect(numbers(tipsAbove(tree, "a"))).toEqual([3, 8, 9])
    expect(numbers(tipsAbove(tree, "c"))).toEqual([])
  })

  it("ends on a cycle of bases, with no tip", () => {
    const cycle = [pr(20, "p", "q"), pr(21, "q", "p")]
    expect(numbers(tipsAbove(cycle, "p"))).toEqual([])
    expect(decide(cycle, "p", always)).toEqual({ run: true })
  })
})

describe("below", () => {
  it("walks down from the tip's base, nearest first, to a branch that is no pull request's head", () => {
    expect(numbers(below(STACK, "b"))).toEqual([2, 1])
    expect(numbers(below(STACK, "rebuild/main"))).toEqual([])
  })

  it("stops at a closed pull request, and skips a fork's of the same branch name", () => {
    expect(numbers(below([pr(10, "x", "rebuild/main"), pr(12, "z", "y")], "y"))).toEqual([])
    expect(numbers(below([pr(30, "a", "rebuild/main", true), ...STACK], "b"))).toEqual([2, 1])
  })

  it("ends on a cycle of bases", () => {
    expect(numbers(below([pr(20, "p", "q"), pr(21, "q", "p")], "p"))).toEqual([20, 21])
  })
})

describe("isTesting", () => {
  const job = (name: string, status: string) => ({ name, status })

  it("is a run whose Stack tip finished and a test of which is queued or running", () => {
    expect(isTesting([job("Stack tip", "completed"), job("E2E Tests", "in_progress")])).toBe(true)
    expect(isTesting([job("Stack tip", "completed"), job("Unit Tests", "queued")])).toBe(true)
  })

  it("is not a run still deciding, nor one whose tests were skipped", () => {
    expect(isTesting([job("Stack tip", "in_progress"), job("Unit Tests", "queued")])).toBe(false)
    expect(
      isTesting([
        job("Stack tip", "completed"),
        job("Unit Tests", "completed"),
        job("CI Summary", "in_progress"),
        job("Cancel the runs below", "in_progress"),
      ]),
    ).toBe(false)
  })

  it("is a run from before the Stack tip job, which always tested", () => {
    expect(isTesting([job("Lint & Typecheck", "in_progress")])).toBe(true)
  })
})

describe("coveredSentence", () => {
  it("names the tip whose run covers the pull request, and links its checks to read before merging", () => {
    const one = coveredSentence("o/r", [3])
    expect(one).toStartWith("Not the stack's tip: #3's run covers this pull request.")
    expect(one).toEndWith("Check its result before merging: https://github.com/o/r/pull/3/checks")
  })

  it("names and links each tip when there are several", () => {
    const two = coveredSentence("o/r", [3, 5])
    expect(two).toStartWith("Not the stack's tip: the runs of #3, #5 cover this pull request.")
    expect(two).toEndWith(
      "Check their results before merging: https://github.com/o/r/pull/3/checks https://github.com/o/r/pull/5/checks",
    )
  })
})

describe("parsing gh's answers", () => {
  it("reads gh pr list's pull requests", () => {
    const listed = JSON.stringify([{ ...A, title: "ignored" }])
    expect(parsePullRequests(listed)).toEqual([A])
  })

  it("names the item that isn't a pull request, and refuses a non-list", () => {
    expect(() => parsePullRequests(JSON.stringify([A, { number: 2 }]))).toThrow(
      "gh pr list's item 1 is not a pull request with number,headRefName,headRefOid,baseRefName,isCrossRepository",
    )
    expect(() => parsePullRequests("{}")).toThrow("gh pr list gave no list")
  })

  it("refuses a pull request whose isCrossRepository is missing or not a boolean", () => {
    // Read as absent, it would count a fork's pull request as this repository's.
    const { isCrossRepository: _, ...noFork } = A
    for (const item of [noFork, { ...A, isCrossRepository: "false" }])
      expect(() => parsePullRequests(JSON.stringify([item]))).toThrow(
        "gh pr list's item 0 is not a pull request",
      )
  })

  it("reads gh run list's runs, and names the item that isn't one", () => {
    const run = { databaseId: 11, headBranch: "b", headSha: "sha-b" }
    expect(parseRuns(JSON.stringify([{ ...run, url: "ignored" }]))).toEqual([run])
    expect(() => parseRuns(JSON.stringify([{ databaseId: 11, headBranch: "b" }]))).toThrow(
      "gh run list's item 0 is not a run with databaseId,headBranch,headSha",
    )
    expect(() => parseRuns("{}")).toThrow("gh run list gave no list")
  })

  it("reads a run's jobs, and names the item that isn't one", () => {
    expect(
      parseJobs(JSON.stringify({ jobs: [{ name: "Unit Tests", status: "queued", id: 1 }] })),
    ).toEqual([{ name: "Unit Tests", status: "queued" }])
    expect(() => parseJobs(JSON.stringify({ jobs: [{ name: "x" }] }))).toThrow(
      "the jobs answer's item 0 has no name and status",
    )
    expect(() => parseJobs("[]")).toThrow("the jobs answer has no jobs")
  })
})

/** A run as the fake gh lists it: `status` is the run's, `jobs` what its jobs answer gives. */
interface FakeRun {
  readonly databaseId: number
  readonly headBranch: string
  readonly headSha: string
  readonly status: string
  readonly jobs: ReadonlyArray<RunJob>
}

/** What the fake gh answers: `compare` maps `<base>...<head>` to its status, and a missing one fails. */
interface World {
  readonly prs: ReadonlyArray<OpenPullRequest>
  readonly compare?: Readonly<Record<string, string>>
  readonly runs?: ReadonlyArray<FakeRun>
  readonly refuseCancel?: boolean
}

/** A gh that answers from `world` and records each call; it throws on a call it has no answer for. */
const fakeGh = (world: World) => {
  const calls: Array<ReadonlyArray<string>> = []
  const flag = (args: ReadonlyArray<string>, name: string) => args[args.indexOf(name) + 1]
  const gh: Gh = (args) => {
    calls.push(args)
    const [group, command = ""] = args
    // Like gh, at most `--limit` items.
    const limit = Number(flag(args, "--limit"))
    if (group === "pr" && command === "list") return JSON.stringify(world.prs.slice(0, limit))
    if (group === "run" && command === "list") {
      // Only the fields `--json` names, as gh gives.
      const fields = (flag(args, "--json") ?? "").split(",")
      return JSON.stringify(
        (world.runs ?? [])
          .filter((run) => run.status === flag(args, "--status"))
          .slice(0, limit)
          .map(({ databaseId, headBranch, headSha }) => {
            const all: Readonly<Record<string, unknown>> = { databaseId, headBranch, headSha }
            return Object.fromEntries(fields.filter((f) => f in all).map((f) => [f, all[f]]))
          }),
      )
    }
    if (group === "run" && command === "cancel") return world.refuseCancel === true ? undefined : ""
    const compare = /^repos\/o\/r\/compare\/(.+)$/.exec(command)
    if (group === "api" && compare?.[1] !== undefined) {
      const status = world.compare?.[compare[1]]
      return status === undefined ? undefined : `${status}\n`
    }
    const jobs = /^repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/.exec(command)
    const run = world.runs?.find((r) => String(r.databaseId) === jobs?.[1])
    if (group === "api" && run !== undefined) return JSON.stringify({ jobs: run.jobs })
    throw new Error(`the fake gh has no answer for: gh ${args.join(" ")}`)
  }
  const cancelled = () =>
    calls.filter(([group, command]) => group === "run" && command === "cancel").map((c) => c[4])
  return { gh, calls, cancelled }
}

const job = (name: string, status: string): RunJob => ({ name, status })
const TESTING = [job("Stack tip", "completed"), job("Unit Tests", "in_progress")]

describe("runDecide", () => {
  // b was pushed alone as sha-b2, so the tip, c at sha-c, holds it only if the compare says so.
  const world = (status: string | undefined): World => ({
    prs: STACK,
    compare: status === undefined ? {} : { "sha-b2...sha-c": status },
  })

  it("is covered when the tip's head is ahead of the head or identical to it", () => {
    for (const status of ["ahead", "identical"]) {
      const { lines } = runDecide(fakeGh(world(status)).gh, "o/r", "b", "sha-b2")
      expect(lines[0]).toBe("run=false")
      expect(lines[1]).toStartWith("covered-by=Not the stack's tip: #3's run")
      expect(lines[1]).toContain("https://github.com/o/r/pull/3/checks")
    }
  })

  it("tests when the tip's head is behind the head, diverged from it, or the compare fails", () => {
    for (const status of ["behind", "diverged", undefined])
      expect(runDecide(fakeGh(world(status)).gh, "o/r", "b", "sha-b2").lines).toEqual(["run=true"])
  })

  it("asks no compare when the tip's head is the head", () => {
    const fake = fakeGh({ prs: STACK })
    expect(runDecide(fake.gh, "o/r", "c", "sha-c").lines).toEqual(["run=true"])
    expect(runDecide(fake.gh, "o/r", "b", "sha-c").lines[0]).toBe("run=false")
    expect(fake.calls.filter(([group]) => group === "api")).toEqual([])
  })

  it("does not count a fork's pull request above as the tip, though its head holds the head", () => {
    const prs = [...STACK, pr(7, "f", "c", true)]
    const fake = fakeGh({ prs, compare: { "sha-c...sha-f": "ahead" } })
    const { lines } = runDecide(fake.gh, "o/r", "c", "sha-c")
    expect(lines).toEqual(["run=true"])
  })
})

describe("runCancelBelow", () => {
  // c (#3) is the tip; its base is b. b's run 11 is testing, 12 is still deciding, 13 skipped
  // its tests, and d's run 14 is testing but d (#4) is not below c.
  const RUNS: ReadonlyArray<FakeRun> = [
    { databaseId: 11, headBranch: "b", headSha: "sha-b", status: "in_progress", jobs: TESTING },
    {
      databaseId: 12,
      headBranch: "a",
      headSha: "sha-a",
      status: "queued",
      jobs: [job("Stack tip", "in_progress"), job("Unit Tests", "queued")],
    },
    {
      databaseId: 13,
      headBranch: "a",
      headSha: "sha-a",
      status: "in_progress",
      jobs: [job("Stack tip", "completed"), job("CI Summary", "in_progress")],
    },
    { databaseId: 14, headBranch: "d", headSha: "sha-d", status: "in_progress", jobs: TESTING },
  ]
  const WORLD: World = { prs: STACK, runs: RUNS, compare: { "sha-b...sha-c": "ahead" } }

  it("cancels each run below the tip that is testing, and no other", () => {
    const fake = fakeGh(WORLD)
    const { lines, warnings } = runCancelBelow(fake.gh, "o/r", "CI", "b", "sha-c", false)
    expect(fake.cancelled()).toEqual(["11"])
    expect(lines).toEqual(["2 pull request(s) below: #2 #1", "cancelled run 11 of #2"])
    expect(warnings).toEqual([])
  })

  it("lists the workflow's pull request runs by each status a run may still test in", () => {
    const fake = fakeGh(WORLD)
    runCancelBelow(fake.gh, "o/r", "CI", "b", "sha-c", false)
    const lists = fake.calls.filter(([group, command]) => group === "run" && command === "list")
    const flag = (args: ReadonlyArray<string>, name: string) => args[args.indexOf(name) + 1]
    expect(lists.map((args) => flag(args, "--status"))).toEqual([
      "queued",
      "in_progress",
      "waiting",
      "requested",
    ])
    for (const args of lists) {
      expect(flag(args, "-R")).toBe("o/r")
      expect(flag(args, "--workflow")).toBe("CI")
      expect(flag(args, "--event")).toBe("pull_request")
      expect(flag(args, "--json")?.split(",")).toEqual(
        expect.arrayContaining(["databaseId", "headBranch", "headSha"]),
      )
    }
  })

  it("with --dry-run cancels nothing, and says what it would cancel", () => {
    const fake = fakeGh(WORLD)
    const { lines } = runCancelBelow(fake.gh, "o/r", "CI", "b", "sha-c", true)
    expect(fake.cancelled()).toEqual([])
    expect(lines).toContain("would cancel run 11 of #2")
  })

  it("warns, and fails nothing, when a cancel is refused", () => {
    const { lines, warnings } = runCancelBelow(
      fakeGh({ ...WORLD, refuseCancel: true }).gh,
      "o/r",
      "CI",
      "b",
      "sha-c",
      false,
    )
    expect(warnings).toEqual(["could not cancel run 11 of #2"])
    expect(lines).toEqual(["2 pull request(s) below: #2 #1"])
  })

  it("leaves the run of a head below that the tip's head doesn't hold, as when it was pushed alone", () => {
    // b was pushed alone as sha-b2, its run 15 tests it, and c was then pushed without a restack.
    const pushedAlone: FakeRun = {
      databaseId: 15,
      headBranch: "b",
      headSha: "sha-b2",
      status: "in_progress",
      jobs: TESTING,
    }
    for (const status of ["diverged", "behind", undefined]) {
      const compare: Record<string, string> =
        status === undefined ? {} : { "sha-b2...sha-c": status }
      const fake = fakeGh({ prs: STACK, runs: [pushedAlone], compare })
      const { lines } = runCancelBelow(fake.gh, "o/r", "CI", "b", "sha-c", false)
      expect(fake.cancelled()).toEqual([])
      expect(lines).toContain("left run 15 of #2: this tip's head does not hold sha-b2")
    }
  })

  it("asks whether the tip holds the run's own head, not its pull request's head now", () => {
    // b's run 17 tests sha-b0, from before b was pushed again as sha-b.
    const older: FakeRun = {
      databaseId: 17,
      headBranch: "b",
      headSha: "sha-b0",
      status: "in_progress",
      jobs: TESTING,
    }
    const held = fakeGh({
      prs: STACK,
      runs: [older],
      compare: { "sha-b0...sha-c": "ahead", "sha-b...sha-c": "diverged" },
    })
    runCancelBelow(held.gh, "o/r", "CI", "b", "sha-c", false)
    expect(held.cancelled()).toEqual(["17"])
    const notHeld = fakeGh({
      prs: STACK,
      runs: [older],
      compare: { "sha-b0...sha-c": "diverged", "sha-b...sha-c": "ahead" },
    })
    const { lines } = runCancelBelow(notHeld.gh, "o/r", "CI", "b", "sha-c", false)
    expect(notHeld.cancelled()).toEqual([])
    expect(lines).toContain("left run 17 of #2: this tip's head does not hold sha-b0")
  })

  it("leaves a fork's run on a branch of the same name as one below", () => {
    const forks: FakeRun = {
      databaseId: 16,
      headBranch: "a",
      headSha: "sha-fork-a",
      status: "in_progress",
      jobs: TESTING,
    }
    const fake = fakeGh({ ...WORLD, runs: [...RUNS, forks], compare: { "sha-b...sha-c": "ahead" } })
    runCancelBelow(fake.gh, "o/r", "CI", "b", "sha-c", false)
    expect(fake.cancelled()).toEqual(["11"])
  })

  it("does not walk down through a fork's pull request of a branch below", () => {
    const prs = [pr(30, "b", "a", true), ...STACK.filter((p) => p.number !== 2)]
    const fake = fakeGh({ ...WORLD, prs })
    expect(runCancelBelow(fake.gh, "o/r", "CI", "b", "sha-c", false).lines[0]).toStartWith(
      "0 pull request(s) below",
    )
    expect(fake.cancelled()).toEqual([])
  })
})

describe("gh's list limits", () => {
  // Pull requests on branches of their own, none above or below another of the stack.
  const loose = (count: number) =>
    Array.from({ length: count }, (_, i) => pr(100 + i, `loose-${i}`, "rebuild/main"))

  it("warns when gh pr list returns its limit of 1000, and not below it", () => {
    const full = runDecide(fakeGh({ prs: [...STACK, ...loose(1000)] }).gh, "o/r", "c", "sha-c")
    expect(full.warnings).toEqual([
      "gh pr list returned 1000, its --limit: any past it are left out",
    ])
    const under = runDecide(fakeGh({ prs: [...STACK, ...loose(995)] }).gh, "o/r", "c", "sha-c")
    expect(under.warnings).toEqual([])
    const cancel = runCancelBelow(
      fakeGh({ prs: [...STACK, ...loose(1000)] }).gh,
      "o/r",
      "CI",
      "b",
      "sha-c",
      true,
    )
    expect(cancel.warnings).toEqual([
      "gh pr list returned 1000, its --limit: any past it are left out",
    ])
  })

  it("warns for each status whose gh run list returns its limit of 200, and not below it", () => {
    const runs = (status: string, count: number): ReadonlyArray<FakeRun> =>
      Array.from({ length: count }, (_, i) => ({
        databaseId: 1000 + i,
        headBranch: `loose-${i}`,
        headSha: `sha-loose-${i}`,
        status,
        jobs: [],
      }))
    const world: World = { prs: STACK, runs: [...runs("queued", 201), ...runs("in_progress", 199)] }
    expect(runCancelBelow(fakeGh(world).gh, "o/r", "CI", "b", "sha-c", true).warnings).toEqual([
      "gh run list --status queued returned 200, its --limit: any past it are left out",
    ])
  })
})

describe("the roots: test.yml's push branches, main and rebuild/main", () => {
  // The cutover: rebuild/main's own pull request into main, under every stack off rebuild/main.
  const TREE = [...STACK, pr(50, "rebuild/main", "main")]

  it("are test.yml's on.push.branches", () => {
    const workflow = readFileSync(
      path.join(import.meta.dir, "../.github/workflows/test.yml"),
      "utf8",
    )
    const branches = /^ {2}push:\n {4}branches: \[([^\]]*)\]$/m.exec(workflow)?.[1]
    expect(branches?.split(",").map((branch) => branch.trim())).toEqual([...ROOTS])
  })

  it("test a pull request whose head is one, though stacks sit on it", () => {
    expect(decide(TREE, "rebuild/main", always)).toEqual({ run: true })
    const fake = fakeGh({ prs: TREE, compare: { "sha-rebuild/main...sha-c": "ahead" } })
    expect(runDecide(fake.gh, "o/r", "rebuild/main", "sha-rebuild/main").lines).toEqual([
      "run=true",
    ])
  })

  it("end the walk below before a pull request whose head is one", () => {
    expect(numbers(below(TREE, "b"))).toEqual([2, 1])
    expect(numbers(below(TREE, "rebuild/main"))).toEqual([])
  })

  it("leave the testing run of a pull request whose head is one, though the tip holds its head", () => {
    const cutover: FakeRun = {
      databaseId: 50,
      headBranch: "rebuild/main",
      headSha: "sha-rebuild/main",
      status: "in_progress",
      jobs: TESTING,
    }
    const compare = { "sha-rebuild/main...sha-c": "ahead", "sha-rebuild/main...sha-d": "ahead" }
    for (const [base, tip] of [
      ["b", "sha-c"],
      ["rebuild/main", "sha-d"],
    ] as const) {
      const fake = fakeGh({ prs: TREE, runs: [cutover], compare })
      runCancelBelow(fake.gh, "o/r", "CI", base, tip, false)
      expect(fake.cancelled()).toEqual([])
    }
  })
})

describe("the command line", () => {
  const script = path.join(import.meta.dir, "stack-tip.ts")
  const runScript = (...args: string[]) =>
    Bun.spawnSync(["bun", script, ...args], { stdout: "pipe", stderr: "pipe" })

  it("prints its usage and exits 2 for a command it does not have", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567"
    for (const args of [
      [],
      ["decide", "o/r", "head"],
      ["decide", "o/r", "head", "not-a-sha"],
      // A full sha only: one character more, or a sha with text before it, is not one.
      ["decide", "o/r", "head", `${sha}0`],
      ["decide", "o/r", "head", `x${sha}`],
      ["cancel-below", "o/r", "CI", "b", `${sha}0`],
      ["cancel-below", "o/r", "CI", "b", `x${sha}`],
      ["cancel-below", "o/r", "CI", "b"],
      // The form before the tip's head sha: --dry-run must not be taken for the sha.
      ["cancel-below", "o/r", "CI", "b", "--dry-run"],
      ["cancel-below", "o/r", "CI", "b", sha, "--now"],
    ]) {
      const result = runScript(...args)
      expect(result.exitCode).toBe(2)
      expect(result.stderr.toString()).toContain("usage: bun scripts/stack-tip.ts decide")
    }
  })
})
