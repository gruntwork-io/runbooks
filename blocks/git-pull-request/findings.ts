import { Schema } from "effect"
import { PROVIDERS } from "./fields.ts"

/**
 * What a run that opened a request, or pushed to the one already open from
 * its branch, found, for the card its view draws in the form's place, as
 * earlier versions' "PR #42 opened successfully", its link and "Branch:
 * runbook/1764400000": the provider, whose words name the request and its
 * number (`#42`, `!7`); the request's number and web URL, as `PR_ID` and
 * `PR_URL` give them; the branch pushed, which Git Push runs the block on
 * again; whether the request was already open, so the push updated it; and
 * whether the run changed anything, committing or pushing commits origin
 * lacked: a run on an open request's branch with neither left it as it was.
 * A run that fails, or ends as a warning, finds nothing.
 */
export const PullRequestFindings = Schema.Struct({
  provider: Schema.Literals(PROVIDERS),
  number: Schema.Int,
  url: Schema.String,
  branch: Schema.String,
  alreadyOpen: Schema.Boolean,
  changed: Schema.Boolean,
})
export type PullRequestFindings = typeof PullRequestFindings.Type
