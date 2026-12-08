import { Data, Schema } from "effect"
import { MarkdownRefusal } from "../document/tree.ts"

// File system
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

/**
 * A watch the OS refused because it reached its limit on file watches, as
 * Linux does past `fs.inotify.max_user_watches`. Any other watch that fails
 * is a `FileWatchError`.
 */
export class FileWatchLimitError extends Data.TaggedError("FileWatchLimitError")<{
  readonly cause: unknown
}> {}

// Process
export class SpawnError extends Data.TaggedError("SpawnError")<{
  readonly command: string
  readonly cause: unknown
}> {}

/**
 * A process printed more than its reader holds (`OutputBounds`), so the
 * reader stopped it and took none of what it printed for its answer.
 * `message` says which bound it passed: "it printed more than ...".
 */
export class OutputTooLarge extends Data.TaggedError("OutputTooLarge")<{
  readonly message: string
}> {}

// Path validation
export class PathTraversalError extends Data.TaggedError("PathTraversalError")<{
  readonly path: string
  readonly message: string
}> {}

/**
 * Transport-failure classification for VCS API errors, set by
 * classifyTlsError (src/domain/tls/system-ca.ts). Present only
 * when the failure happened below HTTP (no response was received):
 *  - "tls": trust-store-fixable verification failure (custom/unknown CA)
 *  - "server-cert": the server's own certificate is bad (expired, or issued
 *    for a different hostname) — installing a CA cannot fix it
 *  - "network": DNS / connect / timeout
 * An HTTP 401/403 is an auth outcome and never carries a kind — this split is
 * what keeps a transport failure from ever rendering as invalid credentials.
 */
export type VcsTransportErrorKind = "tls" | "server-cert" | "network"

// GitHub
export class GitHubApiError extends Data.TaggedError("GitHubApiError")<{
  readonly status: number
  readonly message: string
  readonly kind?: VcsTransportErrorKind | undefined
  /**
   * The forge answered that it takes no more requests for now: a 429, or a
   * 403 with GitHub's rate-limit headers (`x-ratelimit-remaining: 0`, or a
   * `retry-after`). Not the token's fault: it says nothing of the sign-in.
   */
  readonly rateLimited?: boolean | undefined
  /**
   * How long a rate limit's headers said to wait, in milliseconds, as the
   * Clock measured it when the answer came: its `retry-after`, or with
   * `x-ratelimit-remaining: 0` its `x-ratelimit-reset`. Only a wait of
   * more than nothing and at most a day (forgeHttp.ts, `waitOf`).
   */
  readonly retryAfterMillis?: number | undefined
  /**
   * Why the system's trust store was not read again before this "tls"
   * failure was given (`withTrustReread`), when the read failed.
   */
  readonly trustNotRead?: string | undefined
}> {}

// GitLab
export class GitLabApiError extends Data.TaggedError("GitLabApiError")<{
  readonly status: number
  readonly message: string
  readonly kind?: VcsTransportErrorKind | undefined
  /**
   * The forge answered that it takes no more requests for now: a 429, or a
   * 403 with GitHub's rate-limit headers (`x-ratelimit-remaining: 0`, or a
   * `retry-after`). Not the token's fault: it says nothing of the sign-in.
   */
  readonly rateLimited?: boolean | undefined
  /**
   * How long a rate limit's headers said to wait, in milliseconds, as the
   * Clock measured it when the answer came: its `retry-after`, or with
   * `x-ratelimit-remaining: 0` its `x-ratelimit-reset`. Only a wait of
   * more than nothing and at most a day (forgeHttp.ts, `waitOf`).
   */
  readonly retryAfterMillis?: number | undefined
  /**
   * Why the system's trust store was not read again before this "tls"
   * failure was given (`withTrustReread`), when the read failed.
   */
  readonly trustNotRead?: string | undefined
}> {}

/**
 * A forge refused a second pull request, or merge request, from a branch
 * (GitHub's 422, GitLab's 409), after the push had put the commits on it,
 * and the request open from it could not be taken in its place: none open
 * from that branch of the repository into the base (`NotFound`), or the
 * lookup failed (`Failed`, with its error).
 */
export class PullRequestAlreadyOpen extends Data.TaggedError("PullRequestAlreadyOpen")<{
  /** The forge's own words of the refusal: GitLab's name the open request. */
  readonly refusal: string
  readonly lookup:
    | { readonly _tag: "NotFound" }
    | { readonly _tag: "Failed"; readonly error: GitHubApiError | GitLabApiError }
}> {}

// Git
export class GitError extends Data.TaggedError("GitError")<{
  readonly command: string
  readonly stderr: string
  readonly exitCode: number
  /**
   * Present when git didn't fail: Runbooks stopped `command`, or stopped
   * reading what it printed, at a limit of its own or at a path it can't
   * read. `stderr` is then Runbooks' sentence saying why, with any path
   * in it marked as namedWord marks one, and `exitCode` is 1.
   */
  readonly stoppedByRunbooks?: true
}> {}

// Boilerplate
export class RenderError extends Data.TaggedError("RenderError")<{
  readonly message: string
  readonly cause?: unknown
  /**
   * Present when the render ran past the time limit its caller gave
   * (`BoilerplateRenderer.renderPreview`), and was stopped.
   */
  readonly tookTooLong?: true
  /** How long it had the renderer to itself before it failed, in milliseconds, where the renderer times it. */
  readonly millis?: number
}> {}

/**
 * A template's render was given an output folder that holds something
 * already: the renderer renders only into one that is empty or not there
 * yet. `path` is that folder.
 */
export class OutputFolderNotEmptyError extends Data.TaggedError("OutputFolderNotEmptyError")<{
  readonly path: string
  readonly message: string
}> {}

/**
 * Failure from the in-process WASM runtime: it could not load, or a render
 * failed or was stopped, where RenderError is a template's own problem.
 */
export class WasmError extends Data.TaggedError("WasmError")<{
  readonly message: string
  /**
   * "load" when loading or instantiating the WASM module itself failed.
   * "internal" for unexpected JS-side problems. "tookTooLong" when a render
   * ran past the time limit its caller gave (`WasmRuntime.renderPreview`),
   * and was stopped.
   */
  readonly kind: "load" | "internal" | "tookTooLong"
  readonly cause?: unknown
  /** How long a bounded render (`WasmRuntime.renderPreview`) had the runtime to itself before it failed, in milliseconds. */
  readonly millis?: number
}> {}

// Session

/** The sessions database could not be opened, or refused a read or write. `action` says which. */
export class SessionDatabaseError extends Data.TaggedError("SessionDatabaseError")<{
  readonly action: string
  readonly cause: unknown
}> {}

// TLS
/** The child process that reads the OS trust store exited non-zero or printed something other than a JSON array of PEMs. */
export class SystemCaReadError extends Data.TaggedError("SystemCaReadError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

// Remote source
/**
 * A remote source that can't be opened: `url` is the source without the
 * credentials typed into it, and `message` says what to do. A schema, as
 * `OpenFromUrl` answers it to the window.
 */
export class RemoteSourceError extends Schema.TaggedError<RemoteSourceError>()(
  "RemoteSourceError",
  { url: Schema.String, message: Schema.String },
) {}

// The `runbooks` command
/**
 * Why main installed no `runbooks` command: `message` says why, in words
 * a person reads as they are. A schema, as `InstallCli` answers it to the
 * window.
 */
export class CliInstallError extends Schema.TaggedError<CliInstallError>()("CliInstallError", {
  message: Schema.String,
}) {}

// Picking a path
/**
 * Why no path came of a person's pick in the OS's dialog: no dialog could
 * be shown, or what it gave is no path Runbooks takes. `message` says why,
 * in words a person reads as they are. A schema, as `PickPath` answers it
 * to the window.
 */
export class PickPathError extends Schema.TaggedError<PickPathError>()("PickPathError", {
  message: Schema.String,
}) {}

// A person's preview of markdown
/**
 * A text the engine did not preview (`PreviewMarkdown`): `reason` for a
 * client to branch on, and `message` for the person, which says where the
 * text goes past what a preview takes where it can and never quotes the
 * text, which may hold a secret. A schema, as `PreviewMarkdown` answers it
 * to the window.
 */
export class MarkdownNotPreviewed extends Schema.TaggedError<MarkdownNotPreviewed>()(
  "MarkdownNotPreviewed",
  { reason: MarkdownRefusal, message: Schema.String },
) {}

/**
 * Why a preview's text was not read, for a reason that is not the text's:
 * what reads it could not start, stopped, or answered with something it
 * does not send (`PreviewParser`). `message` says which, in words a person
 * reads as they are, and never quotes the text. A schema, as
 * `PreviewMarkdown` answers it to the window.
 */
export class PreviewFailed extends Schema.TaggedError<PreviewFailed>()("PreviewFailed", {
  message: Schema.String,
}) {}
