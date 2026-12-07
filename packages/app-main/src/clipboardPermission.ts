/**
 * The one permission the window's page gets: writing text to the
 * clipboard, with `navigator.clipboard.writeText`, as a copy button does
 * (the Files panel's Copy full path, and the copy buttons of the logs, of
 * TemplateInline and of the command palette as they come). Chromium asks
 * it only of a page the person is using (a click), and it gives nothing to
 * read: the page gets no `clipboard-read`. Every other permission stays
 * refused, and so does this one for any page but the window's own (an
 * embed's frame, or a page a link navigated to).
 */

/** Electron's name for writing to the clipboard from a page. */
export const CLIPBOARD_WRITE = "clipboard-sanitized-write"

/**
 * Whether the window's session grants `permission` to a page at `from`, a
 * URL or an origin as Electron gives it, when the window's page is `page`.
 * A custom scheme's origin is "null" to `URL`, so the scheme and the host
 * are compared.
 */
export const grants = (permission: string, from: string | undefined, page: URL): boolean => {
  if (permission !== CLIPBOARD_WRITE || from === undefined) return false
  const asked = URL.parse(from)
  return asked !== null && asked.protocol === page.protocol && asked.host === page.host
}
