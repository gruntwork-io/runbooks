/**
 * The note GitClone shows when a Git URL is an SSH remote on the host of the
 * git credential its block names, since the clone sends the sign-in's token
 * only to an HTTPS URL on that host: an SSH remote uses the person's SSH
 * keys, whatever they signed in with. The view shows it under the URL
 * box with a button to the same repository over HTTPS, and a clone that
 * fails for its access repeats it (`run.ts`).
 */
import { parseGitRemoteUrl } from "@runbooks/core/domain/git/remote-url"

/** URL schemes git runs over SSH. scp-like remotes (`git@host:path`) are SSH too. */
const SSH_SCHEMES = new Set(["ssh", "git+ssh", "ssh+git"])

/** A path segment the HTTPS rewrite will copy as is; anything else gets no rewrite. */
const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/

/** Hostname of a `host[:port]` string, lowercased, or undefined when it does not parse. */
const hostnameOf = (host: string): string | undefined =>
  parseGitRemoteUrl(`https://${host}/`)?.hostname

export interface SshRemoteForSignIn {
  /**
   * The same repository over HTTPS on the sign-in's host, or undefined when
   * the path is not a plain `group/.../project` path that maps across.
   */
  readonly httpsUrl: string | undefined
}

/**
 * Describes `url` when it is an SSH or scp-like remote on the same host as a
 * sign-in (`signInHost`, `host[:port]`), else undefined. The clone sends the
 * sign-in's token only to an HTTPS URL on that host, so a remote on another
 * host would not use the sign-in over HTTPS either.
 *
 * The HTTPS URL uses `signInHost` as given, port included: an SSH port is not
 * the web port, while the sign-in's host is where the instance serves HTTPS.
 */
export function sshRemoteForSignIn(
  url: string,
  signInHost: string,
): SshRemoteForSignIn | undefined {
  const remote = parseGitRemoteUrl(url.trim())
  if (!remote || !(remote.scpLike || SSH_SCHEMES.has(remote.scheme))) return undefined
  if (!remote.hostname || remote.hostname !== hostnameOf(signInHost)) return undefined

  // An scp-like path that starts with `/` or `~` names a directory on the
  // server, which has no HTTPS counterpart.
  const path = remote.scpLike ? remote.path : remote.path.replace(/^\//, "")
  const segments = path.split("/")
  const mapsToHttps =
    segments.length >= 2 && segments.every((s) => SAFE_SEGMENT.test(s) && s !== "." && s !== "..")
  return { httpsUrl: mapsToHttps ? `https://${signInHost}/${segments.join("/")}` : undefined }
}

/** The forge a sign-in is for, as the note names it. */
const NAMES = { github: "GitHub", gitlab: "GitLab" } as const

/** The note shown when an SSH URL will not use the linked sign-in. */
export const sshSignInNote = (provider: keyof typeof NAMES): string =>
  `This URL uses your SSH keys, not your ${NAMES[provider]} sign-in. Use the HTTPS URL to clone with the sign-in.`
