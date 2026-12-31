import path from "path"
import { Effect } from "effect"

import { RUNBOOK_FILE } from "../../document/runbookFile.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { FileNotFoundError, FileReadError } from "../../errors/index.ts"

const ASSET_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogg": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
}

export function getContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  return ASSET_CONTENT_TYPES[ext] ?? "application/octet-stream"
}

export const resolveRunbookPath = (
  inputPath: string,
): Effect.Effect<string, FileNotFoundError | FileReadError, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem

    const stat = yield* fs.stat(inputPath)

    if (stat.isDirectory) {
      const fullPath = path.join(inputPath, RUNBOOK_FILE)
      const exists = yield* fs.exists(fullPath)

      if (!exists) {
        return yield* new FileNotFoundError({ path: fullPath })
      }

      return fullPath
    }

    return inputPath
  })
