import { Console, Deferred, Effect, type Scope, Schema } from "effect"
import type { Registry, ServicesOf } from "@runbooks/blocks-core/registry"
import { homeFoldersOf } from "@runbooks/core/document/files"
import { groupIssues, tallyProblems } from "@runbooks/core/document/issueGroups"
import { loadRunbook } from "@runbooks/core/document/load"
import type { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClient } from "@runbooks/core/services/GitClient"
import { describeFailure } from "./cliFailure.ts"
import { groupLines, shownPath } from "./configProblems.ts"
import { type CliFailure, type ValidateArgs, ValidateReport } from "./contract.ts"
import { openingProblems, type ProblemsOf } from "./openingProblems.ts"
import { findNamedFiles } from "./runbookPaths.ts"

export interface ValidateOptions<R extends Registry> {
  readonly registry: R
  readonly appVersion: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly stop: Deferred.Deferred<void>
}

type Services<R extends Registry> =
  | FileSystem
  | BoilerplateRenderer
  | GitClient
  | Exclude<ServicesOf<R>, Scope.Scope>

type Checked = ValidateReport["runbooks"][number]

const check = <R extends Registry>(
  file: string,
  problemsOf: ProblemsOf,
  { registry, appVersion, env }: ValidateOptions<R>,
): Effect.Effect<Checked, CliFailure, FileSystem> =>
  loadRunbook(file, registry, { appVersion, homeFolders: homeFoldersOf((name) => env[name]) }).pipe(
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
    Effect.map(({ errors, warnings }) => {
      const count = tallyProblems([...errors, ...warnings])
      return {
        path: file,
        errorCount: count.errors,
        warningCount: count.warnings,
        errors,
        warnings,
      }
    }),
  )

function text(checked: ReadonlyArray<Checked>, cwd: string): string {
  const lines: string[] = []
  for (const { path, errors, warnings } of checked) {
    if (errors.length === 0 && warnings.length === 0) lines.push(`${shownPath(path, cwd)}: valid`)
    for (const group of groupIssues([...errors, ...warnings], path))
      lines.push(...groupLines(group, cwd))
  }
  const invalid = checked.filter(({ errorCount }) => errorCount > 0).length
  const errors = checked.reduce((n, { errorCount }) => n + errorCount, 0)
  const warnings = checked.reduce((n, { warningCount }) => n + warningCount, 0)
  lines.push(
    `${checked.length} checked: ${checked.length - invalid} valid, ${invalid} invalid. ${errors} ${errors === 1 ? "error" : "errors"}, ${warnings} ${warnings === 1 ? "warning" : "warnings"}.`,
  )
  return lines.join("\n")
}

const encode = Schema.encodeSync(ValidateReport)

export const validate = <R extends Registry>(
  args: ValidateArgs,
  options: ValidateOptions<R>,
): Effect.Effect<boolean, never, Services<R>> =>
  Effect.gen(function* () {
    const checked: Checked[] = []
    let failure: CliFailure | undefined
    const named = yield* Effect.result(findNamedFiles(args.paths, options.cwd))
    if (named._tag === "Failure") failure = named.failure
    else {
      for (const pattern of named.success.emptyPatterns)
        yield* Console.error(
          `warning: ${describeFailure({ _tag: "NoRunbooks", patterns: [pattern] }, "validate", options.cwd)}`,
        )
      const checking = yield* Effect.result(
        Effect.gen(function* () {
          const problemsOf = yield* openingProblems(options)
          for (const file of named.success.files) {
            if (yield* Deferred.isDone(options.stop))
              return yield* Effect.fail<CliFailure>({ _tag: "Cancelled" })
            checked.push(yield* check(file, problemsOf, options))
          }
        }).pipe(Effect.scoped),
      )
      if (checking._tag === "Failure") failure = checking.failure
    }
    const valid = failure === undefined && checked.every(({ errorCount }) => errorCount === 0)
    const report: ValidateReport = {
      version: 1,
      outcome: valid ? "valid" : "invalid",
      runbooks: checked,
      ...(failure === undefined ? {} : { failure }),
    }
    if (failure !== undefined)
      yield* Console.error(describeFailure(failure, "validate", options.cwd))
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
