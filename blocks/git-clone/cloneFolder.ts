/**
 * Where a clone goes in the session's working folder, as the form's Local
 * Path and Git URL say it: the run's folder (`cloneFolder`), and the
 * preview the view draws under Local Path before any run (`previewOf`).
 * Pure, so the block's definition, its view and the engine read one rule (`folderIn`).
 */
import { Result } from "effect"
import { folderIn, separatorOf } from "@runbooks/core/domain/files/folderInside"
import { gitFolderPart } from "@runbooks/core/domain/git/git-folder"
import { gitRemoteOwnerRepo, parseGitRemoteUrl } from "@runbooks/core/domain/git/remote-url"

/** A URL a clone takes: http(s) or the scp-like `user@host:path`, naming an owner and a repository. */
export const isCloneUrl = (url: string): boolean => {
  const remote = parseGitRemoteUrl(url)
  if (remote === undefined) return false
  const allowed = remote.scpLike
    ? remote.user !== undefined
    : remote.scheme === "https" || remote.scheme === "http"
  return allowed && gitRemoteOwnerRepo(url) !== undefined
}

/**
 * The folder a clone goes in when Local Path is empty: the repository's
 * name, as today, or `repo` for a name that is no folder of its own: none,
 * `.` or `..`, or one git reads as `.git`, such as `https://host/acme/.git.git`'s.
 */
export const repositoryFolder = (url: string): string => {
  const name = gitRemoteOwnerRepo(url)?.repo ?? ""
  return name === "" || name === "." || name === ".." || gitFolderPart(name) !== undefined
    ? "repo"
    : name
}

/** The folder the clone goes in, relative to the working folder, from the form's trimmed Local Path and Git URL. */
export const cloneFolder = (localPath: string, gitUrl: string): string =>
  localPath || repositoryFolder(gitUrl)

/** Where a clone would go: its folder as `session/<folder>`, and the whole path. */
export interface Preview {
  readonly label: string
  readonly path: string
}

/**
 * The preview of the clone the form describes, in the session's working
 * folder `session`, which a window reads as an absolute path. None where
 * the run would refuse the folder or the form can't say it yet: a Git URL
 * the run refuses (`isCloneUrl`), which it does before it looks at any
 * folder; no Local Path and no Git URL to name one from; a folder the run
 * refuses (`folderIn`, the rule it resolves with), or the working folder
 * itself. It draws what that rule resolves to, with the working folder's
 * own separators.
 */
export const previewOf = (
  localPath: string,
  gitUrl: string,
  session: string,
): Preview | undefined => {
  const [local, url] = [localPath.trim(), gitUrl.trim()]
  if (url !== "" && !isCloneUrl(url)) return undefined
  if (local === "" && url === "") return undefined
  // The folder the run resolves, by the rule it resolves with (`resolvePaths`).
  const placed = folderIn(session, cloneFolder(local, url))
  if (Result.isFailure(placed) || placed.success.length === 0) return undefined
  const separator = separatorOf(session)
  const folder = placed.success.join(separator)
  return {
    label: `session/${folder}`,
    path: `${session.replace(/[/\\]+$/, "")}${separator}${folder}`,
  }
}
