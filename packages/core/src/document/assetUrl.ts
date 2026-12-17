import { charactersIn, INVISIBLE_CHARACTER } from "./invisible.ts"

export const ASSET_SCHEME = "runbook-asset"

const IN_ASSETS = /^(?:\.\/)?assets\//

/** The URL parser drops tabs, newlines and trailing spaces, and resolves `.`, `..` and `%2e`. */
export function assetPath(url: string): string | undefined {
  const prefix = IN_ASSETS.exec(url)
  if (prefix === null) return undefined
  const rest = url.slice(prefix[0].length)
  let decoded: string
  let parsed: string
  try {
    decoded = decodeURIComponent(rest.split(/[?#]/, 1)[0] ?? "")
    parsed = decodeURIComponent(URL.parse(`${ASSET_SCHEME}://session/${rest}`)?.pathname ?? "")
  } catch {
    return undefined
  }
  if (decoded.includes("\\") || parsed !== `/${decoded}`) return undefined
  if (decoded.split("/").some((part) => part === "" || part === "." || part === ".."))
    return undefined
  return rest
}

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
