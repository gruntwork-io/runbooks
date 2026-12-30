import { GIT_PROVIDER_FACTS, type GitProvider } from "./providers.ts"
import { hasUnencodedPassword, parseGitRemoteUrl } from "./remote-url.ts"

const isHttpUrl = (parsed: URL): boolean =>
  parsed.protocol === "https:" || parsed.protocol === "http:"

export const gitCredentialUsername = (provider?: GitProvider): string =>
  GIT_PROVIDER_FACTS[provider ?? "github"].credentialUsername

/** What a URL parser refuses, such as an address whose password holds a `/`: all before the last `@` may be its user and password, and `[REDACTED]/@` in their place is refused too. */
const UNREADABLE_ADDRESS = /^([a-z][a-z0-9+.-]*:[/\\]+)([^]*@)?([^?#]*)[^]*$/i

const hideToLastAt = (url: string): string =>
  url
    .replace(/[\t\n\r]/g, "")
    .trim()
    .replace(
      UNREADABLE_ADDRESS,
      (_, scheme: string, user: string | undefined, rest: string) =>
        `${scheme}${user === undefined ? "" : "[REDACTED]/@"}${rest}`,
    )

function withoutCredentials(url: string): string {
  if (hasUnencodedPassword(url)) return hideToLastAt(url)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return hideToLastAt(url)
  }
  const user = isHttpUrl(parsed) ? "" : parsed.username
  if (parsed.username === user && !parsed.password && !parsed.search && !parsed.hash) return url
  parsed.username = user
  parsed.password = ""
  parsed.search = ""
  parsed.hash = ""
  return parsed.toString()
}

/** git reads what is taken out, so what is left is kept only when it reads as the same host and path. */
function bareAddressWithoutCredentials(url: string): string | undefined {
  const left = withoutCredentials(url)
  const [read, written] = [parseGitRemoteUrl(left), parseGitRemoteUrl(url)]
  return read?.host === written?.host && read?.path === written?.path ? left : undefined
}

const GIT_PREFIXED = /^((?:git::\s*)+)([^]*)$/i

export function addressWithoutCredentials(url: string): string | undefined {
  const [, prefix, address] = GIT_PREFIXED.exec(url.replace(/[\t\n\r]/g, "").trim()) ?? []
  if (address === undefined) return bareAddressWithoutCredentials(url)
  const left = bareAddressWithoutCredentials(address)
  if (left === undefined) return undefined
  return left === address ? url : `${prefix}${left}`
}

export const stripUrlCredentials = (url: string): string =>
  addressWithoutCredentials(url) ?? "[REDACTED]"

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

type GitConfigVariable = `GIT_CONFIG${string}`

type NameInAny<V> = V extends unknown ? keyof V : never

export const withVariables = <E extends Variables, V extends Readonly<Record<string, string>>>(
  env: E,
  variables: V & {
    readonly [
      Name in NameInAny<V> as Uppercase<Name & string> extends GitConfigVariable ? Name : never
    ]: never
  },
): E & Variables => {
  const added = Object.entries<string>(variables).filter(
    ([name]) => !name.toUpperCase().startsWith("GIT_CONFIG"),
  )
  return { ...env, ...Object.fromEntries(added) }
}

/** An older git ignores this config without a word: the GitClient layer refuses a git older than MINIMUM_GIT_VERSION before it starts any. */
const UNTRUSTED_REPO_CONFIG = [
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
  ["protocol.ext.allow", "never"],
] as const

type GuardedKey = Lowercase<(typeof UNTRUSTED_REPO_CONFIG)[number][0]>

const GUARDED_KEYS: ReadonlySet<string> = new Set(
  UNTRUSTED_REPO_CONFIG.map(([key]) => key.toLowerCase()),
)

const gitConfigCount = (env: Variables): number => {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10)
  return Number.isInteger(count) && count > 0 ? count : 0
}

function addGitConfig<E extends Variables>(
  env: E,
  entries: ReadonlyArray<readonly [key: string, value: string]>,
): E & Variables {
  const offset = gitConfigCount(env)
  const added: Record<string, string> = { GIT_CONFIG_COUNT: String(offset + entries.length) }
  entries.forEach(([key, value], i) => {
    added[`GIT_CONFIG_KEY_${offset + i}`] = key
    added[`GIT_CONFIG_VALUE_${offset + i}`] = value
  })
  return { ...env, ...added }
}

export const withRepoGuards = <E extends Variables>(env: E): E & Variables =>
  addGitConfig(env, UNTRUSTED_REPO_CONFIG)

const endsInRepoGuards = (env: Variables): boolean => {
  const first = gitConfigCount(env) - UNTRUSTED_REPO_CONFIG.length
  return (
    first >= 0 &&
    UNTRUSTED_REPO_CONFIG.every(
      ([key, value], i) =>
        env[`GIT_CONFIG_KEY_${first + i}`] === key &&
        env[`GIT_CONFIG_VALUE_${first + i}`] === value,
    )
  )
}

export function withGitConfig<E extends Variables, K extends string>(
  env: E,
  entries: ReadonlyArray<
    readonly [
      key: K extends unknown ? (Lowercase<K> extends GuardedKey ? never : K) : never,
      value: string,
    ]
  >,
): E & Variables {
  const added = addGitConfig(
    env,
    entries.filter(([key]) => !GUARDED_KEYS.has(key.toLowerCase())),
  )
  // A file that an entry includes may set a guard's key.
  return endsInRepoGuards(env) ? withRepoGuards(added) : added
}

const GIVE_LOGIN = `printf 'username=%s\\npassword=%s\\n' "$RUNBOOKS_GIT_USERNAME" "$RUNBOOKS_GIT_TOKEN"`

const TOKEN_HELPER = `!f() { ${GIVE_LOGIN}; }; f`

/** For a host with a `_` in its name: git writes it `%5F` as it looks for the host's helpers, which none can be set for. */
const COMPARING_HELPER = `!f() { while IFS= read -r line; do case "$line" in protocol=*) scheme="\${line#*=}" ;; host=*) host="\${line#*=}" ;; esac; done; if [ "$scheme://$host" = "$RUNBOOKS_GIT_ORIGIN" ]; then ${GIVE_LOGIN}; fi; }; f`

const withoutLogin = (reached: string): string => {
  const address = new URL(reached)
  address.username = ""
  address.password = ""
  return address.href
}

export function withGitHttpAuth<E extends Variables>(
  env: E,
  url: string,
  token: string | undefined,
  username = "x-access-token",
  addresses: ReadonlyArray<readonly [given: string, reached: string]> = [[url, url]],
  guards: ReadonlyArray<readonly [key: string, value: string]> = [],
  netrc = false,
): E & Variables {
  if (!token || !isHttpRemoteUrl(url)) return env
  const { origin, hostname } = new URL(url)
  const helper: readonly [string, string] = hostname.includes("_")
    ? ["credential.helper", COMPARING_HELPER]
    : [`credential.${origin}.helper`, TOKEN_HELPER]
  return withGitConfig(
    withVariables(env, {
      RUNBOOKS_GIT_USERNAME: username,
      RUNBOOKS_GIT_TOKEN: token,
      RUNBOOKS_GIT_ORIGIN: origin,
    }),
    [
      ["credential.helper", ""],
      helper,
      [`http.${origin}/.extraHeader`, ""],
      [`http.${origin}/.proactiveAuth`, "none"],
      ...guards.map(
        ([key, value]) => [key, netrc && /\.emptyauth$/i.test(key) ? "true" : value] as const,
      ),
      // Before git asks a helper, curl sends a `.netrc`'s login, but not where git gives it an empty one.
      ...(netrc ? [[`http.${origin}/.emptyAuth`, "true"] as const] : []),
      ...addresses
        .filter(([, reached]) => sameHttpOrigin(reached, url))
        .flatMap(([given, reached]) => {
          const at = withoutLogin(reached)
          return [
            [`http.${at}.proactiveAuth`, "none"] as const,
            ...(netrc ? [[`http.${at}.emptyAuth`, "true"] as const] : []),
            [`url.${at}.insteadOf`, given] as const,
            [`url.${at}.pushInsteadOf`, given] as const,
          ]
        }),
    ],
  )
}
