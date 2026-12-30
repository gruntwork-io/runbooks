import { Schema } from "effect"

export const CloneFindings = Schema.Struct({
  files: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  path: Schema.String,
  inWorkingFolder: Schema.optionalKey(Schema.String),
  earlier: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  local: Schema.optionalKey(Schema.Struct({ remote: Schema.optionalKey(Schema.String) })),
})
export type CloneFindings = typeof CloneFindings.Type

export const earlierChangesSaid = (count: number): string =>
  count === 1
    ? "1 file already had uncommitted changes. Set it aside now if it shouldn't go into a pull request."
    : `${count} files already had uncommitted changes. Set them aside now if they shouldn't go into a pull request.`
