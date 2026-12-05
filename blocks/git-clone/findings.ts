import { Schema } from "effect"

/**
 * What a clone found, for the block's view's done summary, as today's
 * "Clone complete / Downloaded 13 files / Local path: session/target-repo":
 * how many files git lists in the clone, absent when git didn't say, and
 * the clone's folder, absolute and as its label in the session's working
 * folder, which a clone's folder is always in (`labelInside`; absent where
 * the path's text can't give one: the view then shows the absolute path).
 * A run that clones nothing, a local checkout's or Use existing's, finds
 * nothing.
 */
export const CloneFindings = Schema.Struct({
  files: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  path: Schema.String,
  inWorkingFolder: Schema.optionalKey(Schema.String),
})
export type CloneFindings = typeof CloneFindings.Type
