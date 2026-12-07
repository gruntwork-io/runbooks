import { Schema } from "effect"

/**
 * What a run found, for the block's view's done summary, as today's
 * "Clone complete / Downloaded 13 files / Local path: session/target-repo",
 * or, for a local checkout, "Using local checkout / 13 tracked files /
 * Remote: ... / Repository path: session/infra":
 * how many files git lists in the repository, absent when git didn't say,
 * and the repository's folder, absolute and as its label in the session's
 * working folder, which a clone's folder and a local checkout's both are
 * in (`labelInside`; absent where the path's text can't give one: the view
 * then shows the absolute path).
 *
 * `local` is present for a local checkout's run, which cloned nothing, and
 * holds the checkout's remote as its config names it, without a password
 * or token, absent when it has none. A run that uses a folder already
 * there (Use existing) finds nothing.
 */
export const CloneFindings = Schema.Struct({
  files: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  path: Schema.String,
  inWorkingFolder: Schema.optionalKey(Schema.String),
  local: Schema.optionalKey(Schema.Struct({ remote: Schema.optionalKey(Schema.String) })),
})
export type CloneFindings = typeof CloneFindings.Type
