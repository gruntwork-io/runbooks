import { Data, Schema } from "effect"
import { MarkdownRefusal } from "../document/tree.ts"

export class FileNotFoundError extends Data.TaggedError("FileNotFoundError")<{
  readonly path: string
}> {}

export class FileReadError extends Data.TaggedError("FileReadError")<{
  readonly path: string
  readonly cause: unknown
}> {}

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

export class SpawnError extends Data.TaggedError("SpawnError")<{
  readonly command: string
  readonly cause: unknown
}> {}

export class OutputTooLarge extends Data.TaggedError("OutputTooLarge")<{
  readonly message: string
}> {}

export class PathTraversalError extends Data.TaggedError("PathTraversalError")<{
  readonly path: string
  readonly message: string
}> {}

/** Only when no HTTP response came: a 401 or 403 never carries a kind. */
export type VcsTransportErrorKind = "tls" | "server-cert" | "network"

export class GitHubApiError extends Data.TaggedError("GitHubApiError")<{
  readonly status: number
  readonly message: string
  readonly kind?: VcsTransportErrorKind | undefined
  readonly rateLimited?: boolean | undefined
  /** More than 0 and at most a day. */
  readonly retryAfterMillis?: number | undefined
  readonly trustNotRead?: string | undefined
}> {}

export class GitLabApiError extends Data.TaggedError("GitLabApiError")<{
  readonly status: number
  readonly message: string
  readonly kind?: VcsTransportErrorKind | undefined
  readonly rateLimited?: boolean | undefined
  readonly retryAfterMillis?: number | undefined
  readonly trustNotRead?: string | undefined
}> {}

export class PullRequestAlreadyOpen extends Data.TaggedError("PullRequestAlreadyOpen")<{
  readonly refusal: string
  readonly lookup:
    | { readonly _tag: "NotFound" }
    | { readonly _tag: "Failed"; readonly error: GitHubApiError | GitLabApiError }
}> {}

export class GitError extends Data.TaggedError("GitError")<{
  readonly command: string
  readonly stderr: string
  readonly exitCode: number
  /** Present only when Runbooks stopped git, and then `exitCode` is 1 and `stderr` is Runbooks' sentence. */
  readonly stoppedByRunbooks?: true
}> {}

export class RenderError extends Data.TaggedError("RenderError")<{
  readonly message: string
  readonly cause?: unknown
  /** Present only for a render stopped at the time limit its caller gave. */
  readonly tookTooLong?: true
  readonly millis?: number
}> {}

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

export class MarkdownNotPreviewed extends Schema.TaggedError<MarkdownNotPreviewed>()(
  "MarkdownNotPreviewed",
  { reason: MarkdownRefusal, message: Schema.String },
) {}

export class PreviewFailed extends Schema.TaggedError<PreviewFailed>()("PreviewFailed", {
  message: Schema.String,
}) {}
