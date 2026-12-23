export const isReservedEnvName = (name: string): boolean =>
  name.startsWith("RUNBOOK_") || name === "GENERATED_FILES" || name === "REPO_FILES"

/** What a shell exports, a script writes to $RUNBOOK_OUTPUT and a template reads by name. */
export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

export const envNameProblem = (name: string): "notExportable" | "reserved" | undefined =>
  !IDENTIFIER.test(name) ? "notExportable" : isReservedEnvName(name) ? "reserved" : undefined
