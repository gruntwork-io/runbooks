/**
 * A runbook's configuration errors and warnings as opening it finds them,
 * for `runbooks validate` and the report of `runbooks test`. Parsing finds
 * most; the engine finds more when a session opens, reading the files a
 * block names with the block's `fields`: a form that can't be read, an
 * output that names a field its form doesn't have, a key of a field that
 * isn't a map. The window shows them all.
 *
 * Opening trusts nothing: no script runs, no credential block signs in, no
 * session is saved and nothing is watched. The engine's folders are paths
 * under a temporary folder that opening makes nothing in, and that is
 * removed when the scope ends.
 */
import { Effect, Layer } from "effect"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import type { ParseResult } from "@runbooks/core/document/document"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { CliFailure } from "./contract.ts"
import { countErrors, documentErrors } from "./documentErrors.ts"
import { engineFor } from "./testRun.ts"
import { NoCredentialProviders } from "./testIsolation.ts"

export interface OpeningOptions<R extends Registry> {
  readonly registry: R
  readonly appVersion: string
  /** The environment the engine starts from: the process's. */
  readonly env: Readonly<Record<string, string>>
}

export interface OpeningProblems {
  /** Each error once, in file order, the one that counts the rest among them. */
  readonly errors: ReadonlyArray<ConfigError>
  readonly warnings: ReadonlyArray<ConfigWarning>
  /** How many errors the runbook has: those listed, and those counted by the one that counts the rest. */
  readonly total: number
}

/** How a runbook's problems are found: from `parsed`, the runbook as `loadRunbook` read it. */
export type ProblemsOf = (parsed: ParseResult) => Effect.Effect<OpeningProblems, CliFailure>

const refused = (
  errors: ReadonlyArray<ConfigError>,
  warnings: ReadonlyArray<ConfigWarning>,
): OpeningProblems => ({ errors, warnings, total: countErrors(errors) })

/**
 * One engine for every runbook the scope opens, and what finds a runbook's
 * problems in it: `parsed`, the runbook as `loadRunbook` read it. A
 * runbook the parse refuses opens no session and has the errors of its
 * refusal. Any other is opened in a session, as the person who ran the
 * command, and closed once its document is read. Fails when the runbook
 * can't be read after it was.
 */
export const openingProblems = <R extends Registry>(options: OpeningOptions<R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const folder = yield* Effect.acquireRelease(fs.mkdtemp("runbooks-open-"), (dir) =>
      Effect.ignore(fs.rm(dir, { recursive: true, force: true })),
    ).pipe(Effect.orDie)
    const engine = yield* Layer.build(
      engineFor(
        {
          registry: options.registry,
          appVersion: options.appVersion,
          credentialProviders: NoCredentialProviders,
        },
        folder,
        options.env,
        new Map(),
      ),
    )
    const client = yield* makeInProcessClient("person").pipe(Effect.provide(engine))

    const problemsOf: ProblemsOf = (parsed) =>
      Effect.gen(function* () {
        if (parsed._tag === "Invalid") return refused(parsed.errors, parsed.warnings)
        const file = parsed.document.file
        // The caller is a person and the only one of this engine, so a refused command or a failed
        // transport is a bug in Runbooks.
        const opened = yield* client.OpenSession({ path: file }).pipe(
          Effect.catchTags({
            RunbookUnreadable: ({ message }) =>
              Effect.fail<CliFailure>({ _tag: "Unreadable", path: file, message }),
            Forbidden: Effect.die,
            RpcClientError: Effect.die,
          }),
        )
        if (opened._tag === "Invalid") return refused(opened.errors, opened.warnings)
        const { session } = opened.session
        const document = yield* client
          .GetDocument({ session })
          .pipe(Effect.orDie, Effect.ensuring(Effect.ignore(client.CloseSession({ session }))))
        const { errors, total } = documentErrors(
          document.blocks.flatMap((block) => (block._tag === "Misconfigured" ? [block] : [])),
          file,
        )
        return { errors, warnings: document.warnings, total }
      })
    return problemsOf
  })
