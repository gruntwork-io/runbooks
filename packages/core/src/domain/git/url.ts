/**
 * Git URL and credential helpers shared by the GitClient layer, the Electron
 * IPC clone handler, and the remote-source resolver.
 */

/** True for the URL schemes git talks to over HTTP, where a token can apply. */
const isHttpUrl = (parsed: URL): boolean =>
  parsed.protocol === "https:" || parsed.protocol === "http:"

/**
 * The HTTP basic-auth username to send alongside a provider token.
 *
 * GitHub accepts `x-access-token` for every token type. GitLab ignores the
 * username for personal access tokens, but GitLab 16.x and older only accept
 * an OAuth token (e.g. from a glab OAuth login) as the password when the
 * username is `oauth2`, which is also the username GitLab documents. Keyed by
 * provider, never by host, so a self-managed GitLab on an arbitrary hostname
 * still gets `oauth2`.
 */
export const gitCredentialUsername = (provider?: "github" | "gitlab"): string =>
  provider === "gitlab" ? "oauth2" : "x-access-token"

/**
 * `url` less what in it may be a secret, so a remote URL that carries a
 * token (e.g. a checkout someone cloned with one embedded) is safe to
 * display, log, send to the renderer, or write as another repository's
 * remote:
 *
 * - an http(s) URL's user and password, as a token may be either;
 * - any other URL's password, its user kept: in `ssh://git@host/...` the
 *   user is part of the address, not a secret;
 * - any URL's query and fragment (`?private_token=...`): git puts its own
 *   `/info/refs` after them, so it reaches no repository through either.
 *
 * The scp form (`git@host:owner/repo`), a path, and anything `new URL`
 * cannot parse come back unchanged, as does a URL with nothing to remove,
 * which is not re-serialized.
 */
export function stripUrlCredentials(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  const user = isHttpUrl(parsed) ? "" : parsed.username
  if (parsed.username === user && !parsed.password && !parsed.search && !parsed.hash) return url
  parsed.username = user
  parsed.password = ""
  parsed.search = ""
  parsed.hash = ""
  return parsed.toString()
}

/**
 * True when `url` parses as an http(s) URL: exactly the remotes
 * withGitHttpAuth attaches a token to.
 */
export function isHttpRemoteUrl(url: string): boolean {
  try {
    return isHttpUrl(new URL(url))
  } catch {
    return false
  }
}

/**
 * True when `url` parses as a plain `http:` URL (see isHttpRemoteUrl): a
 * remote withGitHttpAuth would send a token to in cleartext.
 */
export function isPlainHttpRemoteUrl(url: string): boolean {
  return isHttpRemoteUrl(url) && new URL(url).protocol === "http:"
}

/**
 * True when `a` and `b` are http(s) URLs with the same origin (scheme, host
 * and port; userinfo and path are ignored). A token bound to one remote URL
 * may be sent to the other only when this holds.
 */
export function sameHttpOrigin(a: string, b: string): boolean {
  try {
    const pa = new URL(a)
    const pb = new URL(b)
    return isHttpUrl(pa) && isHttpUrl(pb) && pa.origin === pb.origin
  } catch {
    return false
  }
}

/**
 * `env` plus git configuration `entries` for one invocation, passed through
 * the environment (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` /
 * `GIT_CONFIG_VALUE_<n>`, git 2.31+). It lasts only as long as the command,
 * is never written to disk, and outranks the repository's, the user's and the
 * system's config files.
 *
 * The entries are appended after any `GIT_CONFIG_COUNT` entries already in
 * `env`, so they win over those too: for a single-valued key git uses the
 * last value it reads.
 */
export function withGitConfig(
  env: Record<string, string | undefined>,
  entries: ReadonlyArray<readonly [key: string, value: string]>,
): Record<string, string | undefined> {
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10)
  const offset = Number.isInteger(existing) && existing > 0 ? existing : 0
  const next: Record<string, string | undefined> = {
    ...env,
    GIT_CONFIG_COUNT: String(offset + entries.length),
  }
  entries.forEach(([key, value], i) => {
    next[`GIT_CONFIG_KEY_${offset + i}`] = key
    next[`GIT_CONFIG_VALUE_${offset + i}`] = value
  })
  return next
}

/**
 * Authenticate one git invocation's HTTP(S) requests to `url` with `token`,
 * without putting the token in the URL.
 *
 * A token embedded in the clone URL is saved verbatim as `remote.origin.url`
 * in the checkout's `.git/config`, and it shows up in `ps` for the life of the
 * process. Instead, this returns `env` plus git configuration passed through
 * the environment (see withGitConfig), which lasts only as long as the command
 * and is never written to disk:
 *
 *  - `credential.helper` is reset to an empty list. Otherwise a rejected token
 *    makes git fall back to the user's credential helper and then tell it to
 *    erase what it returned, deleting the user's own saved login.
 *  - `http.<origin>/.extraHeader` is reset, then set to a basic-auth
 *    `Authorization` header built from `username` and `token`. The reset drops
 *    any stale header for the same host from the user's config (e.g. one a CI
 *    checkout persisted), so exactly one `Authorization` header is sent.
 *
 * The entries are appended after any `GIT_CONFIG_COUNT` entries already in
 * `env`. `env` is returned unchanged when there is no token, or when `url` is
 * not http(s): SSH and scp-form remotes authenticate with SSH keys, and a
 * token has no place there.
 */
export function withGitHttpAuth(
  env: Record<string, string | undefined>,
  url: string,
  token: string | undefined,
  username = "x-access-token",
): Record<string, string | undefined> {
  if (!token) return env
  let origin: string
  try {
    const parsed = new URL(url)
    if (!isHttpUrl(parsed)) return env
    origin = parsed.origin
  } catch {
    return env
  }

  // btoa only takes Latin-1, so encode to UTF-8 bytes first.
  const basic = btoa(String.fromCharCode(...new TextEncoder().encode(`${username}:${token}`)))
  const entries: Array<[string, string]> = [
    ["credential.helper", ""],
    [`http.${origin}/.extraHeader`, ""],
    [`http.${origin}/.extraHeader`, `Authorization: Basic ${basic}`],
  ]

  return withGitConfig(env, entries)
}
