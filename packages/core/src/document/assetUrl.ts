/**
 * The URL of a file in a runbook's assets/ folder: one rule for the window,
 * which makes an image's or a video's (`assetUrl`, through the protocol),
 * and for a block, whose props name a file there (`assetPath`) and whose
 * view loads it with the URL the window makes for its session
 * (`ViewProps.assetUrl`). So a path a block takes is one the window gives
 * a URL for, and main serves that URL (packages/app-main/src/runbookAssets.ts).
 *
 * Pure: it reads no file, and names a file without checking it exists.
 */

import { charactersIn, INVISIBLE_CHARACTER } from "./invisible.ts"

/** The scheme main serves a session's runbook's assets/ folder at, the session's id as host. */
export const ASSET_SCHEME = "runbook-asset"

/** How a URL that names a file in the runbook's assets/ folder starts. */
const IN_ASSETS = /^(?:\.\/)?assets\//

/**
 * What `url` names below the runbook's assets/ folder, as written, its
 * query or fragment kept: or undefined when it names no file there.
 * `./assets/a.png` and `assets/a.png` name `a.png`. A path that,
 * percent-decoded, has an empty, `.` or `..` part or a backslash names
 * none, and so does one with a `%` that starts no character, or one the
 * URL parser would read as another path (it drops a tab or a newline and
 * trailing spaces, and resolves `.` and `..` parts, `%2e` too), so the URL
 * names the file as written.
 */
export function assetPath(url: string): string | undefined {
  const prefix = IN_ASSETS.exec(url)
  if (prefix === null) return undefined
  const rest = url.slice(prefix[0].length)
  let decoded: string
  let parsed: string
  try {
    decoded = decodeURIComponent(rest.split(/[?#]/, 1)[0] ?? "")
    // The host does not change how a path parses.
    parsed = decodeURIComponent(URL.parse(`${ASSET_SCHEME}://session/${rest}`)?.pathname ?? "")
  } catch {
    return undefined
  }
  if (decoded.includes("\\") || parsed !== `/${decoded}`) return undefined
  if (decoded.split("/").some((part) => part === "" || part === "." || part === ".."))
    return undefined
  return rest
}

/**
 * The `runbook-asset:` URL of the file `url` names in the assets/ folder
 * of the runbook that `session` has open (`assetPath`), or undefined when
 * it names none. Its host is the session's id. Each character a reader
 * doesn't see in the path is percent-encoded, as a URL parser writes
 * one and main reads it, so a URL in an attribute, which no one reads,
 * holds none as it is.
 */
export function assetUrl(url: string, session: string): string | undefined {
  const path = assetPath(url)
  if (path === undefined) return undefined
  let encoded = ""
  let from = 0
  for (const found of charactersIn(path, INVISIBLE_CHARACTER)) {
    encoded += path.slice(from, found.index) + encodeURIComponent(found.text)
    from = found.index + found.text.length
  }
  encoded += path.slice(from)
  return `${ASSET_SCHEME}://${session}/${encoded}`
}
