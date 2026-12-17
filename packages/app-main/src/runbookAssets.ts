/** A session id, a lowercase UUID, parses as a host as written and never as an IP address. */
import path from "node:path"
import { Effect, Option } from "effect"
import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"
import type { EngineClient } from "@runbooks/core/protocol"
import { getContentType } from "@runbooks/core/domain/workspace/file"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { fileResponse } from "./byteRange.ts"
import { notFound, servedFile } from "./pathGuard.ts"

const ASSETS_FOLDER = "assets"

const SESSION_HOST = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const isSessionHost = (host: string): boolean => SESSION_HOST.test(host)

export const windowAssetType = (file: string): string => getContentType(file)

const PAGE_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
}

export const pageAssetType = (file: string): string =>
  PAGE_TYPES[path.extname(file).toLowerCase()] ?? windowAssetType(file)

export type SessionRunbook = (host: string) => Effect.Effect<string | undefined>

export const sessionRunbook =
  (client: EngineClient): SessionRunbook =>
  (host) =>
    client.ListSessions().pipe(
      Effect.map((sessions) => sessions.find((session) => session.session === host)?.path),
      Effect.orElseSucceed(() => undefined),
    )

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
