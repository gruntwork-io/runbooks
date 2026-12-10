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
import type { RpcClientError } from "effect/rpc"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import type { ParseResult } from "@runbooks/core/document/document"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { bugInRunbooks } from "@runbooks/core/errors/bug"
import { errorMessage } from "@runbooks/core/errors/message"
import type { Forbidden } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { AtOnce } from "./atOnce.ts"
import type { CliFailure } from "./contract.ts"
import { countErrors, documentErrors } from "./documentErrors.ts"
import { engineFor } from "./testRun.ts"
import { NoCredentialProviders } from "./testIsolation.ts"

export interface OpeningOptions<R extends Registry> {
  readonly registry: R
  readonly appVersion: string
  /** The environment the engine starts from: the process's. */
  readonly env: Readonly<Record<string, string>>
  /** Where a second Ctrl-C or SIGTERM finds the folder the runbooks open in. */
  readonly atOnce?: AtOnce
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
 * What the in-process engine can't do to its one caller, a person: refuse a
 * command, or fail to carry one over a transport that is in process. Each is
 * a bug in Runbooks.
 */
const cannotHappen = {
  Forbidden: ({ command }: Forbidden) =>
    bugInRunbooks(`the in-process engine refused a person's ${command}`),
  RpcClientError: ({ message }: RpcClientError.RpcClientError) =>
    bugInRunbooks(`the in-process transport failed: ${message}`),
}

/**
 * One engine for every runbook the scope opens, and what finds a runbook's
 * problems in it: `parsed`, the runbook as `loadRunbook` read it. A
 * runbook the parse refuses opens no session and has the errors of its
 * refusal. Any other is opened in a session, as the person who ran the
 * command, and closed once its document is read. Fails with `NoTempFolder`
 * when the temporary folder can't be made; `ProblemsOf` fails with
 * `Unreadable` when the runbook can't be read after it was.
 */
export const openingProblems = <R extends Registry>(options: OpeningOptions<R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const folder = yield* Effect.acquireRelease(
      fs.mkdtemp("runbooks-open-").pipe(
        Effect.mapError(({ cause }): CliFailure => ({
          _tag: "NoTempFolder",
          message: errorMessage(cause),
        })),
        Effect.tap((dir) => Effect.sync(() => options.atOnce?.folders.add(dir))),
      ),
      (dir) =>
        Effect.ignore(fs.rm(dir, { recursive: true, force: true })).pipe(
          Effect.andThen(Effect.sync(() => options.atOnce?.folders.delete(dir))),
        ),
    )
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
        const opened = yield* client.OpenSession({ path: file }).pipe(
          Effect.catchTags({
            RunbookUnreadable: ({ message }) =>
              Effect.fail<CliFailure>({ _tag: "Unreadable", path: file, message }),
            ...cannotHappen,
          }),
        )
        if (opened._tag === "Invalid") return refused(opened.errors, opened.warnings)
        const { session } = opened.session
        const document = yield* client.GetDocument({ session }).pipe(
          Effect.catchTags({
            UnknownSession: () => bugInRunbooks("the session OpenSession opened was not open"),
            ...cannotHappen,
          }),
          Effect.ensuring(
            client.CloseSession({ session }).pipe(
              Effect.catchTags({
                UnknownSession: () =>
                  bugInRunbooks("the session OpenSession opened was not open to close"),
                ...cannotHappen,
              }),
            ),
          ),
        )
        const { errors, total } = documentErrors(
          document.blocks.flatMap((block) => (block._tag === "Misconfigured" ? [block] : [])),
          file,
        )
        return { errors, warnings: document.warnings, total }
      })
    return problemsOf
  })
