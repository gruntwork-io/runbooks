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
  readonly file: string
  readonly expected?: string
  readonly received?: string
  readonly suggestion?: string
  /** What the group stands for: its places, or the errors the one that counts the rest stands for. */
  readonly count: number
  /** In document order. */
  readonly places: readonly [Location, ...Location[]]
}

type Problem = ConfigError | ConfigWarning

const severityOf = (problem: Problem): IssueGroup["severity"] =>
  problem._tag === "ConfigError" ? "error" : "warning"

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
    const same = JSON.stringify([severity, code, message, location])
    if (seen.has(same)) continue
    seen.add(same)
    const count = problem._tag === "ConfigError" ? (problem.rest ?? 1) : 1
    const key = JSON.stringify([
      severity,
      code,
      location.file,
      message,
      suggestion,
      expected,
      received,
    ])
    const found = groups.get(key)
    if (found === undefined)
      groups.set(key, {
        severity,
        code,
        message,
        file: location.file,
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

export const issueLines = ({ places }: Pick<IssueGroup, "places">): ReadonlyArray<number> => [
  ...new Set(places.map(({ span }) => span.start.line)),
]
