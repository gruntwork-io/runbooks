import { Result } from "effect"
import { folderIn, separatorOf } from "@runbooks/core/domain/files/folderInside"
import { gitFolderPart } from "@runbooks/core/domain/git/git-folder"
import { gitRemoteOwnerRepo, parseGitRemoteUrl } from "@runbooks/core/domain/git/remote-url"

export const isCloneUrl = (url: string): boolean => {
  const remote = parseGitRemoteUrl(url)
  if (remote === undefined) return false
  const allowed = remote.scpLike
    ? remote.user !== undefined
    : remote.scheme === "https" || remote.scheme === "http"
  return allowed && gitRemoteOwnerRepo(url) !== undefined
}

export const repositoryFolder = (url: string): string => {
  const name = gitRemoteOwnerRepo(url)?.repo ?? ""
  return name === "" || name === "." || name === ".." || gitFolderPart(name) !== undefined
    ? "repo"
    : name
}

export const cloneFolder = (localPath: string, gitUrl: string): string =>
  localPath || repositoryFolder(gitUrl)

export interface Preview {
  readonly label: string
  readonly path: string
}

export const previewOf = (
  localPath: string,
  gitUrl: string,
  session: string,
): Preview | undefined => {
  const [local, url] = [localPath.trim(), gitUrl.trim()]
  if (url !== "" && !isCloneUrl(url)) return undefined
  if (local === "" && url === "") return undefined
  const placed = folderIn(session, cloneFolder(local, url))
  if (Result.isFailure(placed) || placed.success.length === 0) return undefined
  const separator = separatorOf(session)
  const folder = placed.success.join(separator)
  return {
    label: `session/${folder}`,
    path: `${session.replace(/[/\\]+$/, "")}${separator}${folder}`,
  }
}
