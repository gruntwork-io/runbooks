import { Schema } from "effect"
import { PROVIDERS } from "./fields.ts"
import { PullRequestFindings } from "./findings.ts"

export const gitPullRequestShape = {
  class: "task",
  props: Schema.Struct({
    provider: Schema.optionalKey(
      Schema.Literals(PROVIDERS).annotate({
        description:
          'Where the request is opened: `"github"`, a pull request, or `"gitlab"`, a merge request. Without it, the provider of the login `gitAuthId` names, else the one whose token the block has: with both tokens, or neither, the run fails. GitHubPullRequest and GitLabMergeRequest lock it: setting it on one is a configuration error.',
      }),
    ),
  }),
  findings: PullRequestFindings,
} as const
