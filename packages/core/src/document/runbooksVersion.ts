import {
  compareVersions,
  extractVersion,
  parseConstraint,
  parseVersion,
  satisfiesConstraint,
} from "../domain/prerequisites/version.ts"

export const REQUIREMENT_KEY = "runbooks"

const MINIMUMS: ReadonlySet<string> = new Set(["=", ">", ">=", "~>"])

export function versionProblem(requirement: unknown, appVersion: string): string | undefined {
  if (typeof requirement === "number") {
    return `Quote the version of Runbooks in the front matter, as in ${REQUIREMENT_KEY}: ">= 0.28". YAML reads an unquoted 0.30 as the number 0.3.`
  }
  if (typeof requirement !== "string") {
    return `\`${REQUIREMENT_KEY}\` in the front matter must be text, such as ${REQUIREMENT_KEY}: ">= 0.28".`
  }
  const parsed = parseConstraint(requirement)
  if (!parsed.ok) {
    return `\`${REQUIREMENT_KEY}\` in the front matter isn't a version of Runbooks: ${parsed.error}.`
  }

  const current = parseVersion(extractVersion(appVersion) ?? "")
  if (!current || satisfiesConstraint(current, parsed.constraint)) return undefined

  const needed = `This runbook needs Runbooks ${requirement.trim()}, and this is Runbooks ${appVersion}.`
  const tooOld = parsed.constraint.conditions.some(
    (condition) =>
      MINIMUMS.has(condition.operator) &&
      compareVersions(current, condition.version) <= 0 &&
      !satisfiesConstraint(current, { conditions: [condition] }),
  )
  return tooOld ? `${needed} Update Runbooks to use it.` : needed
}
