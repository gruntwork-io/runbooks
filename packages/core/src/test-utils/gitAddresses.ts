import { Arbitrary } from "effect"
import { anyOf, oneOf, textOf } from "./holds.ts"

const SSH = /^(?:ssh|git\+ssh|ssh\+git):\/\//

const withPort = (text: string) => {
  const [, name, port] = /^([^:]*):(\d+)$/.exec(text) ?? []
  return name === undefined || Number(port) > 65_535 ? undefined : { name, port: Number(port) }
}

const isIPv6 = (host: string) => host.includes(":") && URL.canParse(`http://[${host}]`)

/** ssh takes what follows the last `@`, and finds no host in a name with a colon left in it. */
export const named = (userAndHost: string, port: number | undefined) => {
  const host = userAndHost.slice(userAndHost.lastIndexOf("@") + 1).toLowerCase()
  if (host === "" || (host.includes(":") && !isIPv6(host))) return undefined
  return { host: isIPv6(host) ? new URL(`http://[${host}]`).hostname : host, port }
}

/** As git's connect.c reads an address for ssh. */
export const overSsh = (address: string) => {
  const scheme = SSH.exec(address)?.[0]
  if (scheme === undefined && !/^(?!.*:\/\/)[^:/]*:/.test(address)) return undefined
  const text =
    scheme === undefined
      ? address
      : address
          .slice(scheme.length)
          .replace(/%([\da-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
  const open = text.indexOf("@[") + 1
  const close = text[open] === "[" ? text.indexOf("]", open) : -1
  const end = text.indexOf(scheme === undefined ? ":" : "/", Math.max(close, 0))
  if (end < 0) return undefined
  const outside = close < 0 ? undefined : withPort(text.slice(close + 1, end))
  const host =
    close < 0
      ? text.slice(0, end).replace(/^([^:]*):$/, "$1")
      : text.slice(0, open) + text.slice(open + 1, close)
  const inside = outside === undefined ? withPort(host) : undefined
  return named(inside?.name ?? host, (outside ?? inside)?.port)
}

/** As curl reads one, where it reads it: the host ends at the first `/`, `?` or `#`, and starts after the last `@` before that. */
const overHttp = (address: string) => {
  const authority = /^https?:\/\/([^/?#]*)/.exec(address)?.[1] ?? ""
  const [, host, port] =
    /^(\[[\da-f:.]+\]|[^:[\]]+)(?::(\d*))?$/i.exec(authority.replace(/^.*@/, "")) ?? []
  if (host === undefined || Number(port ?? 0) > 65_535 || !URL.canParse(`http://${host}`))
    return undefined
  // A URL parser maps a character outside ASCII to another; a curl with no IDN support sends it as written.
  const sent = /^[\x21-\x7e]*$/.test(host) ? new URL(`http://${host}`).host : host.toLowerCase()
  return { host: sent, port: port ? Number(port) : undefined }
}

/** With one slash or none, `https:` is to git the name of an ssh host. */
export const connection = (address: string) =>
  /^https?:\/\//.test(address) ? overHttp(address) : overSsh(address)

/** The one name outside ASCII here that Runbooks gives in punycode, which is the same name. */
const IDN: Readonly<Record<string, string>> = { "bücher.example": "xn--bcher-kva.example" }

export const namesOf = (host: string) => [host, IDN[host] ?? host]

/** An ssh address with a password and a port: git reads the port as part of the host's name, so it has no host to compare. */
export const PASSWORD_AND_PORT = /^[^/]*\/\/[^/?#]*:[^/?#]*@[^/?#[]*:/

/** git hands an address of another scheme to a program, so where that one connects is not git's to say. */
export const forAHelper = (address: string) =>
  /^[a-z0-9][a-z0-9+.-]*:(?::|\/\/)/i.test(address) &&
  !/^(?:file|git|ssh|git\+ssh|ssh\+git):/.test(address) &&
  !/^(?:https?|ftps?):/i.test(address)

export const anotherProtocol = (address: string) =>
  /^(?!https?:|ssh:|git\+ssh:|ssh\+git:).*:\/\//.test(address)

const user = oneOf([
  "",
  "git@",
  "me:pw@",
  "a%40b@",
  "@",
  "a@b@",
  "me:p/w@",
  "me:p/w/@",
  "x%2Fy@",
  "x%5b@",
  "evil:%2f@",
  "Host\\x@",
  "Host.Example.com\\@",
])
const host = oneOf([
  "host",
  "Host.Example.com",
  "1.2.3.4",
  "a_b",
  "host.",
  "[::1]",
  "[2001:DB8::0:1]",
  "[host]",
  "[host:22]",
  "[host:65536]",
  "[git@host:22]",
  "[git@host]",
  "[::1",
  "::1]",
  "",
  "evil%2f.host",
  "host%40evil",
  "h%6fst",
  "ｈost",
  "ho\u00adst",
  "host。com",
  "bücher.example",
  "[git@host:x]",
])
const mark = oneOf(["", "", "", "", "", "#@evil", "?@evil", "#", "?"])
const port = oneOf(["", "", ":22", ":2222", ":", ":0", ":65536", ":022", ":22x"])
const repo = anyOf(
  oneOf(["o/r.git", "", "~/x", "o/r.git?ref=main"]),
  textOf(
    [
      "o",
      "/",
      "r.git",
      "@[evil]",
      "@",
      "%40",
      "[evil]",
      "%5bevil%5d",
      ":",
      "/../",
      "%2e%2e",
      "?",
      "#",
      "\n",
    ],
    7,
  ),
)
export const addresses = anyOf(
  Arbitrary.map(
    Arbitrary.all([
      oneOf([
        "ssh://",
        "ssh://",
        "ssh://",
        "git+ssh://",
        "ssh+git://",
        "https://",
        "https://",
        "http://",
        "https:/",
        "https:",
        "s3://",
        "SSH://",
        "9x://",
        "9x::",
      ]),
      user,
      host,
      port,
      mark,
      repo,
    ]),
    ([scheme, by, at, on, marked, rest]) => `${scheme}${by}${at}${on}${marked}/${rest}`,
  ),
  Arbitrary.map(
    Arbitrary.all([user, host, oneOf(["", "/"]), repo]),
    ([by, at, slash, rest]) => `${by}${at}:${slash}${rest}`,
  ),
)
