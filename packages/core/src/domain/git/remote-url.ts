import { INVISIBLE_CHARACTER } from "../../document/invisible.ts"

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

/** Whether git may connect to another host than a URL parser reads: the parser maps some characters to others, and git decodes an escape where the parser doesn't. */
const readsAnother = (written: string, read: string): boolean => {
  if (written.includes("%")) return true
  if (/^[\x21-\x7e]*$/.test(written)) return false
  const names = read.split(".")
  const labels = written.split(".")
  return (
    labels.length !== names.length ||
    labels.some(
      (label, i) =>
        /[^\x21-\x7e]/.test(label) &&
        (!names[i]?.startsWith("xn--") ||
          label !== label.normalize("NFKC") ||
          INVISIBLE_CHARACTER.test(label)),
    )
  )
}

const URL_SCHEME = /^[a-z0-9][a-z0-9+.-]*:\/\//i

const REMOTE_HELPER = /^[a-z0-9][a-z0-9+.-]*::/i

/** git matches its schemes by case, and hands any other to a helper program. */
const READ_BY_GIT = /^(?:file|git|ssh|git\+ssh|ssh\+git):/
const READ_BY_CURL = /^(?:https?|ftps?):/i

/** git takes a web scheme with fewer than two slashes for the name of an ssh host. */
const SHORT_WEB_ADDRESS = /^https?:(?!\/\/)/i

const NAME = "[^@/:\\[\\]]+"

const SCP_LIKE = new RegExp(
  `^(?:(${NAME})@)?(?:\\[(?:(${NAME})@)?([^@/\\[\\]]+)\\]|(${NAME})):(.+)$`,
)

const BRACKETED_HOST_PORT = new RegExp(`^(${NAME}):(\\d{1,5})$`)

export const hidesHost = (user: string, path: string): boolean =>
  /%(?:2f|5b)/i.test(user) || /(?:@|%40)(?:\[|%5b)/i.test(path)

const WEB_ADDRESS = /^https?:\/{1,2}([^/?#]*)([^]*)$/i

const REF_OR_FOLDER_IN_PATH =
  /^((?:\/[^/?#]+){2,}?)\/-?\/.*$|^(\/[^/?#]+\/[^/?#]+)\/(?:tree|blob)\/.*$/

const REF_IN_PATH =
  /^((?:\/[^/?#]+){2,}?)\/-\/(?:tree|blob)\/.*$|^(\/[^/?#]+\/[^/?#]+)\/(?:tree|blob)\/.*$/

const NO_REPOSITORY = /^(?:\/+[^/?#]+)?\/*(?:[?#]|$)/

const MAY_BE_HOST = /^(?:\[[^\]]*\]|[^:[\]]+)(?::\d{0,5})?$/

const LABEL = "[\\p{L}\\p{M}\\p{N}_-]+"
const CLEAR_HOST = `(?:(?:${LABEL}\\.)+(?=\\p{L})${LABEL}\\.?|\\d{1,3}(?:\\.\\d{1,3}){3}|localhost|\\[[\\da-f:.]+\\])(?::\\d{0,5})?`

const IS_CLEAR_HOST = new RegExp(`^${CLEAR_HOST}$`, "iu")
const AT_CLEAR_HOST = new RegExp(`@${CLEAR_HOST}(?:/[^/?#]+){2}`, "iu")
const AT_ANY_HOST = new RegExp(`@(?:${CLEAR_HOST}/.|[^@/?#]+(?:/[^/?#]+){2})`, "iu")

export const UNENCODED_PASSWORD =
  "Runbooks doesn't take a web address with two @ before its path, with an @ after other text in a part of its path, or with a later @ where its login may end. If the login holds an @, a /, a \\, a ? or a #, percent-encode it: %40 for @, %2F for /, %5C for \\, %3F for ?, %23 for #. If the address has no login, write its later @ as %40."

/** Whether the login may go on past where a URL parser ends it, as in `https://TOKEN/@host/o/r`. */
export const hasUnencodedPassword = (raw: string): boolean => {
  const address = raw
    .replace(/[\t\n\r]/g, "")
    .trim()
    .replace(/\\/g, "/")
  const [, authority = "", rest = ""] = WEB_ADDRESS.exec(address) ?? []
  if (/@.*@/.test(authority)) return true
  if (!rest.includes("@")) return false
  const host = authority.slice(authority.indexOf("@") + 1)
  const repository = rest.replace(REF_OR_FOLDER_IN_PATH, "$1$2")
  return (
    !MAY_BE_HOST.test(host) ||
    NO_REPOSITORY.test(rest) ||
    /^[^?#]*[^/?#]@/.test(repository) ||
    (IS_CLEAR_HOST.test(host)
      ? AT_CLEAR_HOST.test(repository)
      : AT_ANY_HOST.test(rest.replace(REF_IN_PATH, "$1$2")))
  )
}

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
  if (hostname.startsWith("-") || hostname !== hostname.normalize("NFKC")) return undefined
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
  if (!READ_BY_GIT.test(raw) && !READ_BY_CURL.test(raw)) return undefined
  const hostname = url.hostname.toLowerCase()
  if (hostname.startsWith("-") || url.username.startsWith("-")) return undefined
  const isWeb = /^https?:$/.test(url.protocol)
  // git ends an ssh address's authority at `/` only.
  const authority = (isWeb ? /^[^:]*:\/+([^/?#]*)/ : /^[^:]*:\/+([^/]*)/).exec(raw)?.[1] ?? ""
  const written = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "")
  if (readsAnother(written, hostname)) return undefined
  if (!isWeb && /[?#]/.test(authority)) return undefined
  // As written: the parser drops a segment before `..`, which git reads.
  const afterAuthority = raw.replace(/^[^/]*\/\/[^/?#]*/, "")
  if (!isWeb && hidesHost(url.username + url.password, afterAuthority)) return undefined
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
  if (!raw || raw.startsWith("-") || UNSAFE_CHAR.test(raw) || hasUnencodedPassword(raw))
    return undefined
  if (URL_SCHEME.test(raw)) return parseUrlForm(raw)
  if (REMOTE_HELPER.test(raw) || SHORT_WEB_ADDRESS.test(raw) || /^[a-z]:\//i.test(raw))
    return undefined
  return parseScpLike(raw)
}

export function gitRemoteWebHost(raw: string): string | undefined {
  if (hasUnencodedPassword(raw)) return undefined
  const remote = parseGitRemoteUrl(raw.replace(/^(https?:\/\/+[^/?#]+)[^]*$/i, "$1/"))
  if (!remote?.hostname) return undefined
  if (remote.scheme === "https" || remote.scheme === "http") return remote.host
  try {
    const web = new URL(`https://${remote.hostname}/`)
    return web.href === `https://${web.host}/` && !readsAnother(remote.hostname, web.hostname)
      ? web.host
      : undefined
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
