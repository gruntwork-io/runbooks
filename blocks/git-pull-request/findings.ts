import { Schema } from "effect"
import { PROVIDERS } from "./fields.ts"

export const PullRequestFindings = Schema.Struct({
  provider: Schema.Literals(PROVIDERS),
  number: Schema.Int,
  url: Schema.String,
  branch: Schema.String,
  alreadyOpen: Schema.Boolean,
  changed: Schema.Boolean,
  ended: Schema.optionalKey(Schema.Literals(["merged", "closed"])),
})
export type PullRequestFindings = typeof PullRequestFindings.Type
