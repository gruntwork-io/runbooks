import path from "node:path"
import { Effect, Option } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"

export const servedFile = (
  url: URL,
  root: string,
): Effect.Effect<string | undefined, never, FileSystem> =>
  Effect.gen(function* () {
    let relative: string
    try {
      relative = decodeURIComponent(url.pathname)
    } catch {
      return undefined
    }
    const file = path.resolve(path.join(root, relative))
    const fs = yield* FileSystem
    if (!(yield* fs.isContainedInReal(file, root))) return undefined
    const stat = yield* Effect.option(fs.stat(file))
    return Option.isSome(stat) && stat.value.isFile ? file : undefined
  })

export const notFound = (): Response => new Response(null, { status: 404 })
