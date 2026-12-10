export const CLIPBOARD_WRITE = "clipboard-sanitized-write"

/** A custom scheme's origin is "null" to URL, so the scheme and the host are compared. */
export const grants = (permission: string, from: string | undefined, page: URL): boolean => {
  if (permission !== CLIPBOARD_WRITE || from === undefined) return false
  const asked = URL.parse(from)
  return asked !== null && asked.protocol === page.protocol && asked.host === page.host
}
