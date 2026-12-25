import { GIT_PROVIDER_FACTS, type GitProvider } from "@runbooks/core/domain/git/providers"
import { parseGitRemoteUrl } from "@runbooks/core/domain/git/remote-url"

const SSH_SCHEMES = new Set(["ssh", "git+ssh", "ssh+git"])

const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/

const hostnameOf = (host: string): string | undefined =>
  parseGitRemoteUrl(`https://${host}/`)?.hostname

export interface SshRemoteForSignIn {
  readonly httpsUrl: string | undefined
}

export function sshRemoteForSignIn(
  url: string,
  signInHost: string,
): SshRemoteForSignIn | undefined {
  const remote = parseGitRemoteUrl(url.trim())
  if (!remote || !(remote.scpLike || SSH_SCHEMES.has(remote.scheme))) return undefined
  if (!remote.hostname || remote.hostname !== hostnameOf(signInHost)) return undefined

  const path = remote.scpLike ? remote.path : remote.path.replace(/^\//, "")
  const segments = path.split("/")
  const mapsToHttps =
    segments.length >= 2 && segments.every((s) => SAFE_SEGMENT.test(s) && s !== "." && s !== "..")
  return { httpsUrl: mapsToHttps ? `https://${signInHost}/${segments.join("/")}` : undefined }
}

export const sshSignInNote = (provider: GitProvider): string =>
  `This URL uses your SSH keys, not your ${GIT_PROVIDER_FACTS[provider].name} sign-in. Use the HTTPS URL to clone with the sign-in.`
