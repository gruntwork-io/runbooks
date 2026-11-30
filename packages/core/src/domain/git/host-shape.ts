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

/** Whether `host`, a URL's lowercased host, is a DNS name with an optional port. */
export const isDnsHost = (host: string): boolean => DNS_HOST.test(host)

/** Whether `host`, a URL's lowercased host, is a DNS name or an IPv6 literal, with an optional port. */
export const isDnsOrIpv6Host = (host: string): boolean =>
  DNS_HOST.test(host) || IPV6_HOST.test(host)
