/**
 * The URL parser admits `$ ( ; , ' *` and a backtick in a host, which must never reach
 * an API URL, a CLI's argument, a command a person copies, or the CSP.
 */

const DNS_HOST =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/

const IPV6_HOST = /^\[[0-9a-f:]+\](?::\d{1,5})?$/

const MAX_DNS_LABEL = 63
const MAX_DNS_NAME = 253

const withinDnsLimits = (host: string): boolean => {
  const name = host.replace(/:\d{1,5}$/, "")
  return (
    name.length <= MAX_DNS_NAME && name.split(".").every((label) => label.length <= MAX_DNS_LABEL)
  )
}

export const isDnsHost = (host: string): boolean => DNS_HOST.test(host) && withinDnsLimits(host)

export const isDnsOrIpv6Host = (host: string): boolean => isDnsHost(host) || IPV6_HOST.test(host)

export const hostAsWritten = (raw: string, parsed: URL): boolean => {
  const authority = /^[^/?#]*/.exec(raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ""))?.[0] ?? ""
  const written = authority.toLowerCase()
  const defaultPort = parsed.protocol === "http:" ? ":80" : ":443"
  return written === parsed.host || written === `${parsed.host}${defaultPort}`
}
