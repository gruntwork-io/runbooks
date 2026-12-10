import { cutText } from "../../cut-text.ts"

const OWNER = /^[A-Za-z0-9_-]+$/

const REPOSITORY = /^[A-Za-z0-9._-]+$/

const MAX_QUOTED_NAME = 100

const shown = (name: string): string =>
  JSON.stringify(name.length > MAX_QUOTED_NAME ? `${cutText(name, MAX_QUOTED_NAME)}…` : name)

export const githubOwnerProblem = (owner: string): string | undefined =>
  OWNER.test(owner)
    ? undefined
    : `${shown(owner)} is not a GitHub owner: an owner's name holds only letters, digits, "-" and "_".`

export const githubRepoProblem = (owner: string, repo: string): string | undefined => {
  const problems = [
    githubOwnerProblem(owner),
    REPOSITORY.test(repo) && repo !== "." && repo !== ".."
      ? undefined
      : `${shown(repo)} is not a GitHub repository: a repository's name holds only letters, digits, ".", "-" and "_", and is neither "." nor "..".`,
  ].filter((problem) => problem !== undefined)
  return problems.length === 0 ? undefined : problems.join(" ")
}
