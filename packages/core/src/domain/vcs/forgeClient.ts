import type { Effect } from "effect"
import type { ForgeApiError, ForgeClientShape } from "../../services/ForgeClient.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { GitLabClient } from "../../services/GitLabClient.ts"
import type { GitProvider } from "../git/providers.ts"

export const forgeClientFor = (
  provider: GitProvider,
): Effect.Effect<ForgeClientShape<ForgeApiError>, never, GitHubClient | GitLabClient> => {
  switch (provider) {
    case "github":
      return GitHubClient
    case "gitlab":
      return GitLabClient
  }
}
