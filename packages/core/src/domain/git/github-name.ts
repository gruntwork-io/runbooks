/**
 * The names GitHub gives owners and repositories. GitHub's client builds an
 * API path from nothing else, so a remote's path, which can say anything
 * (`../../user/keys`, `r?x=1#`), never moves a request off the repository's
 * path. GitPullRequest checks an origin with the same rule before it
 * commits.
 */
import { cutText } from "../../cut-text.ts"

/**
 * An owner, a user or an organization: letters, digits and `-`, and the `_`
 * before an enterprise's shortcode that ends a managed user's name. GitHub's
 * own limits (39 characters, no `--`, no `-` at either end) are left to
 * GitHub: they keep no request on another path.
 */
const OWNER = /^[A-Za-z0-9_-]+$/

/**
 * A repository: letters, digits, `.`, `-` and `_`, other than `.` and `..`,
 * which GitHub reserves and a URL's path reads as dot segments.
 */
const REPOSITORY = /^[A-Za-z0-9._-]+$/

/** The most characters of a name a sentence quotes: a remote's path can be any length. */
const MAX_QUOTED_NAME = 100

/** `name` as a sentence quotes it: in quotes, and cut to `MAX_QUOTED_NAME` characters with an ellipsis. */
const shown = (name: string): string =>
  JSON.stringify(name.length > MAX_QUOTED_NAME ? `${cutText(name, MAX_QUOTED_NAME)}…` : name)

/** Why `owner` is not a GitHub owner, as a sentence, or undefined when it is one. */
export const githubOwnerProblem = (owner: string): string | undefined =>
  OWNER.test(owner)
    ? undefined
    : `${shown(owner)} is not a GitHub owner: an owner's name holds only letters, digits, "-" and "_".`

/**
 * Why `owner` and `repo` name no GitHub repository, a sentence for each that
 * is wrong, or undefined when they name one.
 */
export const githubRepoProblem = (owner: string, repo: string): string | undefined => {
  const problems = [
    githubOwnerProblem(owner),
    REPOSITORY.test(repo) && repo !== "." && repo !== ".."
      ? undefined
      : `${shown(repo)} is not a GitHub repository: a repository's name holds only letters, digits, ".", "-" and "_", and is neither "." nor "..".`,
  ].filter((problem) => problem !== undefined)
  return problems.length === 0 ? undefined : problems.join(" ")
}
