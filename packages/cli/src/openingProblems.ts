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
  readonly env: Readonly<Record<string, string>>
  readonly atOnce?: AtOnce
}

export interface OpeningProblems {
  readonly errors: ReadonlyArray<ConfigError>
  readonly warnings: ReadonlyArray<ConfigWarning>
  readonly total: number
}

export type ProblemsOf = (parsed: ParseResult) => Effect.Effect<OpeningProblems, CliFailure>

const refused = (
  errors: ReadonlyArray<ConfigError>,
  warnings: ReadonlyArray<ConfigWarning>,
): OpeningProblems => ({ errors, warnings, total: countErrors(errors) })

const cannotHappen = {
  Forbidden: ({ command }: Forbidden) =>
    bugInRunbooks(`the in-process engine refused a person's ${command}`),
  RpcClientError: ({ message }: RpcClientError.RpcClientError) =>
    bugInRunbooks(`the in-process transport failed: ${message}`),
}

// Opening trusts nothing: no script runs, no credential block signs in, no session is saved and nothing is watched.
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
