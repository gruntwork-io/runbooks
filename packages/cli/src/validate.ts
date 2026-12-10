/**
 * `runbooks validate`: each runbook opened as the app opens it, and its
 * configuration errors and warnings printed with their lines
 * (`openingProblems.ts`). Nothing runs and nothing is trusted: it reads each
 * runbook and the files its blocks name, and nothing else.
 */
import { Console, Deferred, Effect, type Scope, Schema } from "effect"
import type { Registry, ServicesOf } from "@runbooks/blocks-core/registry"
import { loadRunbook } from "@runbooks/core/document/load"
import type { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClient } from "@runbooks/core/services/GitClient"
import type { AtOnce } from "./atOnce.ts"
import { describeFailure } from "./cliFailure.ts"
import { problemLines, shownPath } from "./configProblems.ts"
import { type CliFailure, type ValidateArgs, ValidateReport } from "./contract.ts"
import { openingProblems, type ProblemsOf } from "./openingProblems.ts"
import { findRunbooks } from "./runbookPaths.ts"

export interface ValidateOptions<R extends Registry> {
  readonly registry: R
  /** Checked against each runbook's `runbooks:` requirement. */
  readonly appVersion: string
  /** Where relative paths resolve, and what printed paths are relative to. */
  readonly cwd: string
  /** The environment the engine opens each runbook with. */
  readonly env: Readonly<Record<string, string>>
  /** Completes on the first Ctrl-C or SIGTERM. No runbook is checked after it does. */
  readonly stop: Deferred.Deferred<void>
  /** Where a second Ctrl-C or SIGTERM finds the folder the runbooks open in. */
  readonly atOnce?: AtOnce
}

type Services<R extends Registry> =
  | FileSystem
  | BoilerplateRenderer
  | GitClient
  | Exclude<ServicesOf<R>, Scope.Scope>

/** A runbook checked: its place in the report, and how many errors it has, which its `errors` may count more of. */
interface Checked {
  readonly runbook: ValidateReport["runbooks"][number]
  readonly errors: number
}

const check = <R extends Registry>(
  file: string,
  problemsOf: ProblemsOf,
  { registry, appVersion }: ValidateOptions<R>,
): Effect.Effect<Checked, CliFailure, FileSystem> =>
  loadRunbook(file, registry, { appVersion }).pipe(
    Effect.catchTags({
      FileNotFoundError: () => Effect.fail<CliFailure>({ _tag: "PathNotFound", path: file }),
      FileReadError: ({ cause }) =>
        Effect.fail<CliFailure>({
          _tag: "Unreadable",
          path: file,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    }),
    Effect.flatMap(problemsOf),
    Effect.map(({ errors, warnings, total }) => ({
      runbook: { path: file, errors, warnings },
      errors: total,
    })),
  )

/** The report as a person reads it. */
function text(checked: ReadonlyArray<Checked>, cwd: string): string {
  const lines: string[] = []
  for (const { runbook } of checked) {
    const { path, errors, warnings } = runbook
    if (errors.length === 0 && warnings.length === 0) lines.push(`${shownPath(path, cwd)}: valid`)
    for (const problem of [...errors, ...warnings]) lines.push(...problemLines(problem, cwd))
  }
  const invalid = checked.filter(({ errors }) => errors > 0).length
  const errors = checked.reduce((n, { errors: e }) => n + e, 0)
  const warnings = checked.reduce((n, { runbook }) => n + runbook.warnings.length, 0)
  lines.push(
    `${checked.length} checked: ${checked.length - invalid} valid, ${invalid} invalid. ${errors} ${errors === 1 ? "error" : "errors"}, ${warnings} ${warnings === 1 ? "warning" : "warnings"}.`,
  )
  return lines.join("\n")
}

const encode = Schema.encodeSync(ValidateReport)

/**
 * Validates the runbooks `args` names and writes the report: the data to
 * stdout, a failure's message to stderr. True when every runbook is valid.
 * The first path that names nothing, a runbook that cannot be read, a
 * temporary folder that cannot be made, or a Ctrl-C or SIGTERM (`stop`)
 * stops the command; the report holds the runbooks checked before it.
 */
export const validate = <R extends Registry>(
  args: ValidateArgs,
  options: ValidateOptions<R>,
): Effect.Effect<boolean, never, Services<R>> =>
  Effect.gen(function* () {
    const checked: Checked[] = []
    let failure: CliFailure | undefined
    const files = yield* Effect.result(findRunbooks(args.paths, options.cwd))
    if (files._tag === "Failure") failure = files.failure
    else {
      const checking = yield* Effect.result(
        Effect.gen(function* () {
          const problemsOf = yield* openingProblems(options)
          for (const file of files.success) {
            if (yield* Deferred.isDone(options.stop))
              return yield* Effect.fail<CliFailure>({ _tag: "Cancelled" })
            checked.push(yield* check(file, problemsOf, options))
          }
        }).pipe(Effect.scoped),
      )
      if (checking._tag === "Failure") failure = checking.failure
    }
    const valid = failure === undefined && checked.every(({ errors }) => errors === 0)
    const report: ValidateReport = {
      version: 1,
      outcome: valid ? "valid" : "invalid",
      runbooks: checked.map(({ runbook }) => runbook),
      ...(failure === undefined ? {} : { failure }),
    }
    if (failure !== undefined) yield* Console.error(describeFailure(failure, "validate"))
    switch (args.output) {
      case "json":
        yield* Console.log(JSON.stringify(encode(report), null, 2))
        break
      case "text":
        if (checked.length > 0 || failure === undefined)
          yield* Console.log(text(checked, options.cwd))
        break
      default: {
        const unhandled: never = args.output
        throw new Error(`Unhandled output format: ${String(unhandled)}`)
      }
    }
    return valid
  })
