import { Schema } from "effect"

export const CloneFindings = Schema.Struct({
  files: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  path: Schema.String,
  inWorkingFolder: Schema.optionalKey(Schema.String),
  local: Schema.optionalKey(Schema.Struct({ remote: Schema.optionalKey(Schema.String) })),
})
export type CloneFindings = typeof CloneFindings.Type
