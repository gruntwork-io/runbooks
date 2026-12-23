const isHttpUrl = (parsed: URL): boolean =>
  parsed.protocol === "https:" || parsed.protocol === "http:"

export const gitCredentialUsername = (provider?: "github" | "gitlab"): string =>
  provider === "gitlab" ? "oauth2" : "x-access-token"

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

export function isHttpRemoteUrl(url: string): boolean {
  try {
    return isHttpUrl(new URL(url))
  } catch {
    return false
  }
}

export function isPlainHttpRemoteUrl(url: string): boolean {
  return isHttpRemoteUrl(url) && new URL(url).protocol === "http:"
}

export function sameHttpOrigin(a: string, b: string): boolean {
  try {
    const pa = new URL(a)
    const pb = new URL(b)
    return isHttpUrl(pa) && isHttpUrl(pb) && pa.origin === pb.origin
  } catch {
    return false
  }
}

type Variables = Readonly<Record<string, string | undefined>>

export const withVariables = <E extends Variables>(
  env: E,
  variables: Readonly<Record<string, string>>,
): E & Variables => ({ ...env, ...variables })

/** git reads GIT_CONFIG_<n> (2.31+) up to GIT_CONFIG_COUNT; a single-valued key takes the last. */
export function withGitConfig<E extends Variables>(
  env: E,
  entries: ReadonlyArray<readonly [key: string, value: string]>,
): E & Variables {
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10)
  const offset = Number.isInteger(existing) && existing > 0 ? existing : 0
  const added: Record<string, string> = { GIT_CONFIG_COUNT: String(offset + entries.length) }
  entries.forEach(([key, value], i) => {
    added[`GIT_CONFIG_KEY_${offset + i}`] = key
    added[`GIT_CONFIG_VALUE_${offset + i}`] = value
  })
  return withVariables(env, added)
}

export function withGitHttpAuth<E extends Variables>(
  env: E,
  url: string,
  token: string | undefined,
  username = "x-access-token",
): E & Variables {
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
