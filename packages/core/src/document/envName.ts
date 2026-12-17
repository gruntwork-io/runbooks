export const isReservedEnvName = (name: string): boolean =>
  name.startsWith("RUNBOOK_") || name === "GENERATED_FILES" || name === "REPO_FILES"

const EXPORTABLE = /^[A-Za-z_][A-Za-z0-9_]*$/

export const envNameProblem = (name: string): "notExportable" | "reserved" | undefined =>
  !EXPORTABLE.test(name) ? "notExportable" : isReservedEnvName(name) ? "reserved" : undefined
