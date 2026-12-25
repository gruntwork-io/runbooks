import { Schema } from "effect"
import { GIT_PROVIDERS } from "@runbooks/core/domain/git/providers"

export const PullRequestFindings = Schema.Struct({
  provider: Schema.Literals(GIT_PROVIDERS),
  number: Schema.Int,
  url: Schema.String,
  branch: Schema.String,
  alreadyOpen: Schema.Boolean,
  changed: Schema.Boolean,
  ended: Schema.optionalKey(Schema.Literals(["merged", "closed"])),
})
export type PullRequestFindings = typeof PullRequestFindings.Type
