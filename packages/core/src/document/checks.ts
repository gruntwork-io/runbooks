import { sensitiveNames, unknownFields } from "./checks/fields.ts"
import { ignoredSettings, olderProps, unknownProps } from "./checks/props.ts"
import {
  folderChecks,
  referencesInScripts,
  sourcesOutsideRunbook,
  unnamedRepositories,
} from "./checks/scripts.ts"
import {
  envNameConflicts,
  unlistedTargets,
  unnamedGitCredentials,
  unusedSignIns,
} from "./checks/signIns.ts"
import { suggestions } from "./checks/suggestions.ts"
import { type RunbookFacts } from "./facts.ts"
import { type Finding, Findings } from "./findings.ts"

export type Check = (facts: RunbookFacts, errored: ReadonlySet<number>) => Iterable<Finding>

// Listed in the order they report. An error about how a prop is written, at its block, is a line in
// the reading, not a check.
const CHECKS: ReadonlyArray<{ readonly check: Check; readonly runs: "always" | "whenItOpens" }> = [
  { check: unknownProps, runs: "always" },
  { check: olderProps, runs: "always" },
  { check: referencesInScripts, runs: "always" },
  { check: ignoredSettings, runs: "always" },
  { check: envNameConflicts, runs: "whenItOpens" },
  { check: unnamedGitCredentials, runs: "whenItOpens" },
  { check: unnamedRepositories, runs: "whenItOpens" },
  { check: sourcesOutsideRunbook, runs: "whenItOpens" },
  { check: unlistedTargets, runs: "whenItOpens" },
  { check: unknownFields, runs: "whenItOpens" },
  { check: sensitiveNames, runs: "whenItOpens" },
  { check: suggestions, runs: "whenItOpens" },
  { check: unusedSignIns, runs: "whenItOpens" },
  { check: folderChecks, runs: "whenItOpens" },
]

export function runChecks(facts: RunbookFacts, findings: Findings): void {
  for (const { check, runs } of CHECKS) {
    if (runs === "whenItOpens" && findings.refuses()) continue
    for (const finding of check(facts, findings.erroredSoFar())) findings.add(finding)
  }
}
