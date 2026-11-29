/**
 * A runbook's assets: the files in the `assets/` folder beside its runbook
 * file, which the window shows as images, audio and video. Main serves them
 * on the window's session at `runbook-asset://<host>/<path in assets/>`.
 *
 * - The host is the id of the engine's session that has the runbook open.
 *   The engine makes each id with `crypto.randomUUID()`, and a lowercase
 *   UUID parses as a host as written and never as an IP address: it has no
 *   dot, and holds a `-`. Main asks the engine which runbook the session has
 *   open. A host that is not such an id, or names no open session, gets
 *   nothing.
 * - The path guard: the URL's path is percent-decoded before the check, so
 *   the path checked is the path served, and must name a regular file inside
 *   assets/ once every symbolic link is followed (pathGuard.ts). Nothing is
 *   served when assets/ is itself a symbolic link: `assets -> .` would make
 *   the whole runbook folder assets/.
 * - The type: the window's session types a file as an image, audio, video
 *   or PDF, and any other as `application/octet-stream`, so the window loads
 *   no page, stylesheet or script from a runbook (`windowAssetType`). The
 *   local embed partition's session (embeds.ts) also types HTML, CSS and
 *   JavaScript, for the pages a view embeds (`pageAssetType`).
 */
import path from "node:path"
import { Effect, Option } from "effect"
import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"
import type { EngineClient } from "@runbooks/core/protocol"
import { getContentType } from "@runbooks/core/domain/workspace/file"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { fileResponse } from "./byteRange.ts"
import { notFound, servedFile } from "./pathGuard.ts"

/** The folder beside a runbook file that its assets are in. */
const ASSETS_FOLDER = "assets"

/** A session id as the engine makes it, and so a host: a lowercase UUID. */
const SESSION_HOST = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Whether `host` is a session id, as a runbook asset's host is. */
export const isSessionHost = (host: string): boolean => SESSION_HOST.test(host)

/** The type of an asset the window shows: an image, audio, video or a PDF. */
export const windowAssetType = (file: string): string => getContentType(file)

/** The types a page adds to the window's, by extension. */
const PAGE_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
}

/** The type of an asset a page in the assets/ folder loads: the window's types, and HTML, CSS and JavaScript. */
export const pageAssetType = (file: string): string =>
  PAGE_TYPES[path.extname(file).toLowerCase()] ?? windowAssetType(file)

/** The runbook file of the open session whose id is `host`, or undefined when none has that id. */
export type SessionRunbook = (host: string) => Effect.Effect<string | undefined>

/** The runbook file of each session the engine `client` talks to has open, by its id. */
export const sessionRunbook =
  (client: EngineClient): SessionRunbook =>
  (host) =>
    client.ListSessions().pipe(
      Effect.map((sessions) => sessions.find((session) => session.session === host)?.path),
      Effect.orElseSucceed(() => undefined),
    )

/**
 * The file `requestUrl` names in the assets/ folder of the runbook its host's
 * session has open (`runbookOf`), or undefined when it names none or the
 * path guard refuses it.
 */
export const runbookAsset = (
  requestUrl: string,
  runbookOf: SessionRunbook,
): Effect.Effect<string | undefined, never, FileSystem> =>
  Effect.gen(function* () {
    const url = URL.parse(requestUrl)
    if (url === null || url.protocol !== `${ASSET_SCHEME}:` || !isSessionHost(url.hostname))
      return undefined
    const runbook = yield* runbookOf(url.hostname)
    if (runbook === undefined) return undefined
    const assets = path.join(path.dirname(runbook), ASSETS_FOLDER)
    const linked = yield* Effect.option((yield* FileSystem).isSymbolicLink(assets))
    if (Option.isNone(linked) || linked.value) return undefined
    return yield* servedFile(url, assets)
  })

/**
 * The answer to `request` for a runbook asset: the file, typed by `typeOf`,
 * or a byte range of it for a GET with a Range header (byteRange.ts), or a
 * 404 for a file the guard refuses or that is not there.
 */
export const serveRunbookAsset = (
  request: Request,
  runbookOf: SessionRunbook,
  typeOf: (file: string) => string,
): Effect.Effect<Response, never, FileSystem> =>
  Effect.gen(function* () {
    const file = yield* runbookAsset(request.url, runbookOf)
    if (file === undefined) return notFound()
    const stat = yield* Effect.option((yield* FileSystem).stat(file))
    if (Option.isNone(stat) || !stat.value.isFile) return notFound()
    const range = request.method === "GET" ? request.headers.get("range") : null
    return yield* fileResponse(file, stat.value.size, typeOf(file), range)
  })
