const URL_LEAD = /^(?:[A-Za-z0-9]+::)?(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/)?/

const redactedQuery = (query: string): string =>
  query
    .split("&")
    .map((part) =>
      part === "" ? part : part.includes("=") ? `${part.split("=")[0]}=<redacted>` : "<redacted>",
    )
    .join("&")

/** go-getter reads credentials in a URL's userinfo and query: sshkey, aws_access_key_secret. */
export function redactedUrl(url: string): string {
  const lead = URL_LEAD.exec(url)?.[0] ?? ""
  const rest = url.slice(lead.length)
  const at = rest.lastIndexOf("@")
  const after = rest.slice(at + 1)
  const queryAt = rest.slice(0, Math.max(at, 0)).includes("?")
    ? 0
    : after.includes("?")
      ? after.indexOf("?") + 1
      : after.length
  return `${lead}${at < 0 ? "" : "<redacted>@"}${after.slice(0, queryAt)}${redactedQuery(after.slice(queryAt))}`
}
