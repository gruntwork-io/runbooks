import {
  byPlace,
  type ConfigError,
  type ConfigErrorCode,
  type ConfigWarning,
  type ConfigWarningCode,
  type Location,
} from "./configError.ts"

export interface IssueGroup {
  readonly severity: "error" | "warning"
  readonly code: ConfigErrorCode | ConfigWarningCode
  readonly message: string
  readonly expected?: string
  readonly received?: string
  readonly suggestion?: string
  /** What the group stands for: its places, or the problems the one that counts the rest stands for. */
  readonly count: number
  readonly places: readonly [Location, ...Location[]]
}

type Problem = ConfigError | ConfigWarning

const severityOf = (problem: Problem): IssueGroup["severity"] =>
  problem._tag === "ConfigError" ? "error" : "warning"

export const sameProblem = (problem: Problem): string =>
  JSON.stringify([severityOf(problem), problem.code, problem.message, problem.location])

/** Each problem once, however many blocks list it. */
export function eachOnce<P extends Problem>(problems: readonly [P, ...P[]]): readonly [P, ...P[]] {
  const [first, ...others] = problems
  const seen = new Set([sameProblem(first)])
  return [
    first,
    ...others.filter((problem) => {
      const same = sameProblem(problem)
      return !seen.has(same) && seen.add(same)
    }),
  ]
}

export interface ProblemTally {
  readonly errors: number
  readonly warnings: number
}

/** How many problems a runbook has: each once, whatever number of blocks lists it, with the ones a runbook leaves out. */
export function tallyProblems(problems: ReadonlyArray<Problem>): ProblemTally {
  const seen = new Set<string>()
  const tally = { error: 0, warning: 0 }
  for (const problem of problems) {
    const same = sameProblem(problem)
    if (seen.has(same)) continue
    seen.add(same)
    tally[severityOf(problem)] += problem.rest ?? 1
  }
  return { errors: tally.error, warnings: tally.warning }
}

export function groupIssues(
  problems: ReadonlyArray<Problem>,
  runbook: string,
): ReadonlyArray<IssueGroup> {
  const order = byPlace(runbook)
  const seen = new Set<string>()
  const groups = new Map<
    string,
    {
      -readonly [K in keyof IssueGroup]: K extends "places"
        ? [Location, ...Location[]]
        : IssueGroup[K]
    }
  >()
  for (const problem of [...problems].sort(order)) {
    const { code, message, location, suggestion } = problem
    const severity = severityOf(problem)
    const expected = problem._tag === "ConfigError" ? problem.expected : undefined
    const received = problem._tag === "ConfigError" ? problem.received : undefined
    const same = sameProblem(problem)
    if (seen.has(same)) continue
    seen.add(same)
    const count = problem.rest ?? 1
    const key = JSON.stringify([severity, code, message, suggestion, expected, received])
    const found = groups.get(key)
    if (found === undefined)
      groups.set(key, {
        severity,
        code,
        message,
        ...(expected === undefined ? {} : { expected }),
        ...(received === undefined ? {} : { received }),
        ...(suggestion === undefined ? {} : { suggestion }),
        count,
        places: [location],
      })
    else {
      found.count += count
      found.places.push(location)
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(a.severity === "warning") - Number(b.severity === "warning") ||
      order({ location: a.places[0] }, { location: b.places[0] }),
  )
}

interface IssueSpot {
  readonly file: string
  readonly line: number
  readonly block: Location["block"]
}

export function issueSpots({ places }: Pick<IssueGroup, "places">): ReadonlyArray<IssueSpot> {
  const spots = new Map<string, IssueSpot>()
  for (const { file, span, block } of places) {
    const key = JSON.stringify([file, span.start.line])
    if (spots.get(key)?.block === undefined) spots.set(key, { file, line: span.start.line, block })
  }
  return [...spots.values()]
}

export function issueWhere(
  group: Pick<IssueGroup, "places">,
  nameOf: (file: string) => string | undefined,
): string {
  const files = new Map<string, Set<number>>()
  for (const { file, span } of group.places)
    files.set(file, (files.get(file) ?? new Set()).add(span.start.line))
  return [...files]
    .map(([file, lines]) => {
      const name = nameOf(file)
      return `${name === undefined ? "" : `${name} `}${lines.size === 1 ? "line" : "lines"} ${[...lines].join(", ")}`
    })
    .join(", ")
}
