/**
 * Whether Runbooks sets `name` for every run: `RUNBOOK_OUTPUT`, `RUNBOOK_ENV`
 * and the rest of the `RUNBOOK_` names, `GENERATED_FILES` and `REPO_FILES`.
 * Nothing else a run's environment is built from may set one.
 */
export const isReservedEnvName = (name: string): boolean =>
  name.startsWith("RUNBOOK_") || name === "GENERATED_FILES" || name === "REPO_FILES"

/** What POSIX allows a shell to export. */
const EXPORTABLE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Why a run's environment cannot take `name`, if it cannot. */
export const envNameProblem = (name: string): "notExportable" | "reserved" | undefined =>
  !EXPORTABLE.test(name) ? "notExportable" : isReservedEnvName(name) ? "reserved" : undefined
