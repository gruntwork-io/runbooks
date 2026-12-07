/**
 * The hosts a forge client sends a token to, by their shape. The URL parser
 * admits characters such as `$` `(` `;` `,` `'` `*` and a backtick in a
 * host, which must never reach an API URL, a CLI's argument, a command a
 * person copies, or the CSP.
 */

/** A lowercase DNS hostname with an optional port. */
const DNS_HOST =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/

/** An IPv6 literal as the URL parser writes one, in brackets, with an optional port. */
const IPV6_HOST = /^\[[0-9a-f:]+\](?::\d{1,5})?$/

/** DNS's limits (RFC 1035): a label of at most 63 characters, a name of at most 253. */
const MAX_DNS_LABEL = 63
const MAX_DNS_NAME = 253

/** Whether `host`, its port dropped, keeps DNS's limits. */
const withinDnsLimits = (host: string): boolean => {
  const name = host.replace(/:\d{1,5}$/, "")
  return (
    name.length <= MAX_DNS_NAME && name.split(".").every((label) => label.length <= MAX_DNS_LABEL)
  )
}

/** Whether `host`, a URL's lowercased host, is a DNS name with an optional port. */
export const isDnsHost = (host: string): boolean => DNS_HOST.test(host) && withinDnsLimits(host)

/** Whether `host`, a URL's lowercased host, is a DNS name or an IPv6 literal, with an optional port. */
export const isDnsOrIpv6Host = (host: string): boolean => isDnsHost(host) || IPV6_HOST.test(host)

/**
 * Whether `parsed`, the URL `raw` parses to (with `https://` put in front
 * when `raw` has no scheme), has the host `raw` writes, as written but for
 * its case and a default port. The parser reads a backslash as a slash,
 * drops a tab or a newline, decodes a percent-escape and reads a number as
 * an IPv4 address: each would send a token to a host nobody wrote.
 */
export const hostAsWritten = (raw: string, parsed: URL): boolean => {
  const authority = /^[^/?#]*/.exec(raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ""))?.[0] ?? ""
  const written = authority.toLowerCase()
  const defaultPort = parsed.protocol === "http:" ? ":80" : ":443"
  return written === parsed.host || written === `${parsed.host}${defaultPort}`
}
