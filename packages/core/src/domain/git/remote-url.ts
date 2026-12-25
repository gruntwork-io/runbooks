export interface GitRemoteUrl {
  readonly scpLike: boolean
  readonly scheme: string
  readonly user?: string | undefined
  readonly hostname: string
  readonly port?: string | undefined
  readonly host: string
  readonly path: string
}

export interface GitRemoteOwnerRepo {
  readonly owner: string
  readonly repo: string
}

const UNSAFE_CHAR = /[\s\p{Cc}\\]/u

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i

const REMOTE_HELPER = /^[a-z][a-z0-9+.-]*::/i

const NAME = "[^@/:\\[\\]]+"

const SCP_LIKE = new RegExp(
  `^(?:(${NAME})@)?(?:\\[(?:(${NAME})@)?([^@/\\[\\]]+)\\]|(${NAME})):(.+)$`,
)

const BRACKETED_HOST_PORT = new RegExp(`^(${NAME}):(\\d{1,5})$`)

export const hidesHost = (user: string, path: string): boolean =>
  /%(?:2f|5b)/i.test(user) || /(?:@|%40)(?:\[|%5b)/i.test(path)

const withPort = (hostname: string, port: string | undefined): string =>
  port ? `${hostname}:${port}` : hostname

function ipv6Hostname(literal: string): string | undefined {
  if (!literal.includes(":")) return undefined
  try {
    return new URL(`http://[${literal}]/`).hostname
  } catch {
    return undefined
  }
}

function parseScpLike(raw: string): GitRemoteUrl | undefined {
  const match = SCP_LIKE.exec(raw)
  if (!match) return undefined
  const [, outerUser, innerUser, bracketed, plain, matchedPath] = match
  const path = matchedPath!
  if (outerUser !== undefined && innerUser !== undefined) return undefined
  if (hidesHost("", path)) return undefined
  const user = outerUser ?? innerUser
  if (user?.startsWith("-")) return undefined

  let hostname: string
  let port: string | undefined
  if (plain !== undefined) {
    hostname = plain
  } else {
    const host = bracketed!
    const ipv6 = ipv6Hostname(host)
    const hostPort = ipv6 ? undefined : BRACKETED_HOST_PORT.exec(host)
    if (ipv6) {
      hostname = ipv6
    } else if (hostPort) {
      if (Number(hostPort[2]!) > 65535) return undefined
      hostname = hostPort[1]!
      port = hostPort[2]!
    } else if (!host.includes(":")) {
      hostname = host
    } else {
      return undefined
    }
  }
  if (hostname.startsWith("-")) return undefined
  hostname = hostname.toLowerCase()

  return {
    scpLike: true,
    scheme: "ssh",
    ...(user ? { user } : {}),
    hostname,
    ...(port ? { port } : {}),
    host: withPort(hostname, port),
    path,
  }
}

function parseUrlForm(raw: string): GitRemoteUrl | undefined {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  const hostname = url.hostname.toLowerCase()
  if (hostname.startsWith("-") || url.username.startsWith("-")) return undefined
  // As written: the parser drops a segment before `..`, which git reads.
  const afterAuthority = raw.replace(/^[^/]*\/\/[^/?#]*/, "")
  if (!/^https?:$/.test(url.protocol) && hidesHost(url.username + url.password, afterAuthority))
    return undefined
  const port = url.port || undefined
  return {
    scpLike: false,
    scheme: url.protocol.slice(0, -1).toLowerCase(),
    ...(url.username ? { user: url.username } : {}),
    hostname,
    ...(port ? { port } : {}),
    host: withPort(hostname, port),
    path: url.pathname,
  }
}

export function parseGitRemoteUrl(raw: string): GitRemoteUrl | undefined {
  if (!raw || raw.startsWith("-") || UNSAFE_CHAR.test(raw)) return undefined
  if (URL_SCHEME.test(raw)) return parseUrlForm(raw)
  if (REMOTE_HELPER.test(raw) || /^[a-z]:\//i.test(raw)) return undefined
  return parseScpLike(raw)
}

export function gitRemoteWebHost(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    if (url.protocol === "https:" || url.protocol === "http:") return url.host || undefined
  } catch {
    // Not a WHATWG URL, such as an scp-like remote.
  }
  const hostname = parseGitRemoteUrl(raw)?.hostname
  if (!hostname) return undefined
  try {
    const web = new URL(`https://${hostname}/`)
    return web.href === `https://${web.host}/` ? web.host : undefined
  } catch {
    return undefined
  }
}

export function gitRemoteOwnerRepo(raw: string): GitRemoteOwnerRepo | undefined {
  const remote = parseGitRemoteUrl(raw)
  if (!remote) return undefined
  const parts = remote.path.split("/").filter(Boolean)
  const repo = parts.pop()
  if (repo === undefined || parts.length === 0) return undefined
  return {
    owner: parts.join("/"),
    repo: repo.replace(/\.git$/, ""),
  }
}
