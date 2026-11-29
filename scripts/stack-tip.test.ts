import { describe, expect, it } from "bun:test"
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
  it("names the tip, or each tip, whose run covers the pull request", () => {
    expect(coveredSentence([3])).toBe("Not the stack's tip: #3's run covers this pull request.")
    expect(coveredSentence([3, 5])).toBe(
      "Not the stack's tip: the runs of #3, #5 cover this pull request.",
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

  it("reads gh run list's runs, and names the item that isn't one", () => {
    const listed = JSON.stringify([{ databaseId: 11, headBranch: "b", url: "ignored" }])
    expect(parseRuns(listed)).toEqual([{ databaseId: 11, headBranch: "b" }])
    expect(() => parseRuns(JSON.stringify([{ databaseId: 11 }]))).toThrow(
      "gh run list's item 0 is not a run with databaseId,headBranch",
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
    if (group === "pr" && command === "list") return JSON.stringify(world.prs)
    if (group === "run" && command === "list")
      return JSON.stringify(
        (world.runs ?? [])
          .filter((run) => run.status === flag(args, "--status"))
          .map(({ databaseId, headBranch }) => ({ databaseId, headBranch })),
      )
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
    { databaseId: 11, headBranch: "b", status: "in_progress", jobs: TESTING },
    {
      databaseId: 12,
      headBranch: "a",
      status: "queued",
      jobs: [job("Stack tip", "in_progress"), job("Unit Tests", "queued")],
    },
    {
      databaseId: 13,
      headBranch: "a",
      status: "in_progress",
      jobs: [job("Stack tip", "completed"), job("CI Summary", "in_progress")],
    },
    { databaseId: 14, headBranch: "d", status: "in_progress", jobs: TESTING },
  ]
  const WORLD: World = { prs: STACK, runs: RUNS, compare: { "sha-b...sha-c": "ahead" } }

  it("cancels each run below the tip that is testing, and no other", () => {
    const fake = fakeGh(WORLD)
    const { lines, warnings } = runCancelBelow(fake.gh, "o/r", "CI", "b", false)
    expect(fake.cancelled()).toEqual(["11"])
    expect(lines).toEqual(["2 pull request(s) below: #2 #1", "cancelled run 11 of #2"])
    expect(warnings).toEqual([])
  })

  it("lists the workflow's pull request runs by each status a run may still test in", () => {
    const fake = fakeGh(WORLD)
    runCancelBelow(fake.gh, "o/r", "CI", "b", false)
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
      expect(flag(args, "--json")?.split(",")).toContain("headBranch")
    }
  })

  it("with --dry-run cancels nothing, and says what it would cancel", () => {
    const fake = fakeGh(WORLD)
    const { lines } = runCancelBelow(fake.gh, "o/r", "CI", "b", true)
    expect(fake.cancelled()).toEqual([])
    expect(lines).toContain("would cancel run 11 of #2")
  })

  it("warns, and fails nothing, when a cancel is refused", () => {
    const { lines, warnings } = runCancelBelow(
      fakeGh({ ...WORLD, refuseCancel: true }).gh,
      "o/r",
      "CI",
      "b",
      false,
    )
    expect(warnings).toEqual(["could not cancel run 11 of #2"])
    expect(lines).toEqual(["2 pull request(s) below: #2 #1"])
  })

  it("does not walk down through a fork's pull request of a branch below", () => {
    const prs = [pr(30, "b", "a", true), ...STACK.filter((p) => p.number !== 2)]
    const fake = fakeGh({ ...WORLD, prs })
    expect(runCancelBelow(fake.gh, "o/r", "CI", "b", false).lines[0]).toStartWith(
      "0 pull request(s) below",
    )
    expect(fake.cancelled()).toEqual([])
  })
})

describe("the command line", () => {
  const script = path.join(import.meta.dir, "stack-tip.ts")
  const runScript = (...args: string[]) =>
    Bun.spawnSync(["bun", script, ...args], { stdout: "pipe", stderr: "pipe" })

  it("prints its usage and exits 2 for a command it does not have", () => {
    for (const args of [
      [],
      ["decide", "o/r", "head"],
      ["cancel-below", "o/r", "CI", "b", "--now"],
    ]) {
      const result = runScript(...args)
      expect(result.exitCode).toBe(2)
      expect(result.stderr.toString()).toContain("usage: bun scripts/stack-tip.ts decide")
    }
  })
})
