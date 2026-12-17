/** On a file:// page Chromium counts any file:// URL as 'self': the page has its own scheme. */
import { Effect } from "effect"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import { servedFile } from "./pathGuard.ts"
import { PAGE_SCHEME } from "./schemes.ts"

const PAGE_HOST = "window"

export const APP_PAGE = new URL(`${PAGE_SCHEME}://${PAGE_HOST}/index.html`)

export function isPageUrl(url: string, page: URL): boolean {
  const parsed = URL.parse(url)
  if (parsed === null) return false
  parsed.hash = ""
  const bare = new URL(page)
  bare.hash = ""
  return parsed.href === bare.href
}

export const pageFile = (
  requestUrl: string,
  root: string,
): Effect.Effect<string | undefined, never, FileSystem> => {
  const url = URL.parse(requestUrl)
  if (url === null || url.protocol !== `${PAGE_SCHEME}:` || url.hostname !== PAGE_HOST)
    return Effect.succeed(undefined)
  return servedFile(url, root)
}
