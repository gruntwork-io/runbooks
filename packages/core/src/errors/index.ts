import { Data, Predicate, Schema } from "effect"
import type { NeverStarted } from "@runbooks/blocks-core/contract"
import { MarkdownRefusal } from "../document/tree.ts"

export class FileNotFoundError extends Data.TaggedError("FileNotFoundError")<{
  readonly path: string
}> {}

export class FileReadError extends Data.TaggedError("FileReadError")<{
  readonly path: string
  readonly cause: unknown
}> {}

/** True also when a file has taken the place of one of the path's folders. */
export const isMissing = (error: FileNotFoundError | FileReadError): boolean =>
  error._tag === "FileNotFoundError" ||
  (Predicate.hasProperty(error.cause, "code") && error.cause.code === "ENOTDIR")

export class FileWriteError extends Data.TaggedError("FileWriteError")<{
  readonly path: string
  readonly cause: unknown
}> {}

export class FileWatchError extends Data.TaggedError("FileWatchError")<{
  readonly cause: unknown
}> {}

export class FileWatchLimitError extends Data.TaggedError("FileWatchLimitError")<{
  readonly cause: unknown
}> {}

/** A `notPermitted` names a folder only when it is the folder that can't be entered. */
export type StartFailure =
  | { readonly why: "programMissing" }
  | { readonly why: "folderMissing"; readonly folder: string; readonly fileInItsPlace: boolean }
  | { readonly why: "notPermitted"; readonly folder?: string }
  | { readonly why: "other" }

export class SpawnError extends Data.TaggedError("SpawnError")<{
  readonly command: string
  readonly cause: unknown
  readonly failure: StartFailure
  readonly reason?: string
}> {}

export const neverStartedOf = ({ command, failure }: SpawnError): NeverStarted =>
  failure.why === "folderMissing"
    ? { why: failure.why, program: command, folder: failure.folder }
    : { ...failure, program: command }

export const startFailureCode = ({ _tag, cause }: SpawnError): string =>
  Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : _tag

export class OutputTooLarge extends Data.TaggedError("OutputTooLarge")<{
  readonly message: string
}> {}

export class PathTraversalError extends Data.TaggedError("PathTraversalError")<{
  readonly path: string
  readonly message: string
}> {}

export type VcsTransportErrorKind = "tls" | "server-cert" | "network"

export const MAX_RETRY_AFTER_MILLIS = 24 * 60 * 60 * 1000

export const RetryAfterMillis = Schema.Number.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(MAX_RETRY_AFTER_MILLIS),
).pipe(Schema.brand("RetryAfterMillis"))
export type RetryAfterMillis = typeof RetryAfterMillis.Type

interface ForgeErrorFields {
  readonly status: number
  readonly message: string
  readonly kind?: VcsTransportErrorKind | undefined
  readonly rateLimited?: boolean | undefined
  readonly retryAfterMillis?: RetryAfterMillis | undefined
  readonly trustNotRead?: string | undefined
  readonly answer?: "unusable" | "neverAsked" | undefined
}

/** Status 0 is no HTTP response: none came, the one failure a transport kind goes with, or no request was sent (`neverAsked`). An `unusable` answer keeps its own status. */
export type ForgeFailure =
  | (Pick<ForgeErrorFields, "message" | "kind" | "trustNotRead"> & {
      readonly status: 0
      readonly rateLimited?: undefined
      readonly retryAfterMillis?: undefined
      readonly answer?: undefined
    })
  | (Pick<ForgeErrorFields, "status" | "message" | "rateLimited" | "retryAfterMillis"> & {
      readonly kind?: undefined
      readonly trustNotRead?: undefined
      readonly answer?: undefined
    })
  | (Pick<ForgeErrorFields, "message"> &
      (
        | { readonly status: number; readonly answer: "unusable" }
        | { readonly status: 0; readonly answer: "neverAsked" }
      ) & {
        readonly kind?: undefined
        readonly trustNotRead?: undefined
        readonly rateLimited?: undefined
        readonly retryAfterMillis?: undefined
      })

export class GitHubApiError extends Data.TaggedError("GitHubApiError")<ForgeErrorFields> {
  constructor(failure: ForgeFailure) {
    super(failure)
  }
}

export class GitLabApiError extends Data.TaggedError("GitLabApiError")<ForgeErrorFields> {
  constructor(failure: ForgeFailure) {
    super(failure)
  }
}

export class OpenRequestExists extends Data.TaggedError("OpenRequestExists")<{
  readonly refusal: string
}> {}

export class PullRequestAlreadyOpen extends Data.TaggedError("PullRequestAlreadyOpen")<{
  readonly refusal: string
  readonly lookup:
    | { readonly _tag: "NotFound" }
    | { readonly _tag: "Failed"; readonly error: GitHubApiError | GitLabApiError }
}> {}

interface GitErrorFields {
  readonly command: string
  readonly stderr: string
  readonly exitCode: number
  readonly stoppedByRunbooks?: true
  readonly noRepository?: true
  readonly tokenWithheld?: { readonly host?: string }
}

export class GitError extends Data.TaggedError("GitError")<GitErrorFields> {
  constructor(
    failure: Pick<GitErrorFields, "command" | "stderr" | "tokenWithheld"> &
      (
        | {
            readonly exitCode: number
            readonly stoppedByRunbooks?: never
            readonly noRepository?: true
          }
        | {
            readonly exitCode: 1
            readonly stoppedByRunbooks: true
            readonly noRepository?: never
          }
      ),
  ) {
    super(failure)
  }
}

interface RenderErrorFields {
  readonly message: string
  readonly cause?: unknown
  readonly tookTooLong?: true
  readonly millis?: number
}

export class RenderError extends Data.TaggedError("RenderError")<RenderErrorFields> {
  constructor(
    failure: Pick<RenderErrorFields, "message" | "cause"> &
      (
        | { readonly tookTooLong?: never; readonly millis?: number }
        | { readonly tookTooLong: true; readonly millis: number }
      ),
  ) {
    super(failure)
  }
}

export class OutputFolderNotEmptyError extends Data.TaggedError("OutputFolderNotEmptyError")<{
  readonly path: string
  readonly message: string
}> {}

export class WasmError extends Data.TaggedError("WasmError")<{
  readonly message: string
  readonly kind: "load" | "internal" | "tookTooLong"
  readonly cause?: unknown
  readonly millis?: number
}> {}

export class SessionDatabaseError extends Data.TaggedError("SessionDatabaseError")<{
  readonly action: string
  readonly cause: unknown
}> {}

export class SystemCaReadError extends Data.TaggedError("SystemCaReadError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export class RemoteSourceError extends Schema.TaggedError<RemoteSourceError>()(
  "RemoteSourceError",
  { url: Schema.String, message: Schema.String },
) {}

export class CliInstallError extends Schema.TaggedError<CliInstallError>()("CliInstallError", {
  message: Schema.String,
}) {}

export class PickPathError extends Schema.TaggedError<PickPathError>()("PickPathError", {
  message: Schema.String,
}) {}

export class OpenFolderError extends Schema.TaggedError<OpenFolderError>()("OpenFolderError", {
  message: Schema.String,
}) {}

export class RunbookFileGone extends Schema.TaggedError<RunbookFileGone>()("RunbookFileGone", {
  path: Schema.String,
}) {}

export class MarkdownNotPreviewed extends Schema.TaggedError<MarkdownNotPreviewed>()(
  "MarkdownNotPreviewed",
  { reason: MarkdownRefusal, message: Schema.String },
) {}

export class PreviewFailed extends Schema.TaggedError<PreviewFailed>()("PreviewFailed", {
  message: Schema.String,
}) {}
