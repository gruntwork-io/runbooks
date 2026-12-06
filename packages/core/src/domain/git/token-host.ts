import { DEFAULT_GITHUB_HOST, tryNormalizeGitHubHost } from "./github-host.ts"
import { DEFAULT_GITLAB_HOST, tryNormalizeGitLabHost } from "./gitlab-host.ts"

/**
 * The host a run's `GITHUB_HOST` or `GITLAB_HOST` binds its provider's
 * token to, from `written`, the variable's value: the provider's public host
 * when it is unset or blank, and undefined when it names no host, never the
 * public host, since reading a typo as it would send a corporate host's
 * token there. GitClone and GitPullRequest both read it so.
 */
export const tokenHost = (
  provider: "github" | "gitlab",
  written: string | undefined,
): string | undefined => {
  const blank = written === undefined || written.trim() === ""
  switch (provider) {
    case "github":
      return blank ? DEFAULT_GITHUB_HOST : tryNormalizeGitHubHost(written)
    case "gitlab":
      return blank ? DEFAULT_GITLAB_HOST : tryNormalizeGitLabHost(written)
    default: {
      const unhandled: never = provider
      throw new Error(`No host for provider ${String(unhandled)}`)
    }
  }
}
