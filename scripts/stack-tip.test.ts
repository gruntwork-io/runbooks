import { describe, expect, it } from "bun:test"
import path from "node:path"
import {
  below,
  coveredSentence,
  decide,
  isTesting,
  type OpenPullRequest,
  parseJobs,
  parsePullRequests,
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
