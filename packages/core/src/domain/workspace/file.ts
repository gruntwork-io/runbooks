/**
 * File reading utilities.
 *
 * Provides runbook path resolution and asset MIME-type resolution.
 */

import path from "path"
import { Effect } from "effect"

import { FileSystem } from "../../services/FileSystem.ts"
import { FileNotFoundError, FileReadError } from "../../errors/index.ts"

// ---------------------------------------------------------------------------
// Asset content types
// ---------------------------------------------------------------------------

/**
 * Runbook asset extensions mapped to their MIME types, for the Content-Type
 * of the runbook-asset:// protocol's responses.
 */
const ASSET_CONTENT_TYPES: Record<string, string> = {
  // Images
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  // Documents
  ".pdf": "application/pdf",
  // Media
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogg": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
}

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

/**
 * Return the MIME content-type for a filename based on its extension.
 * Falls back to `"application/octet-stream"` for unknown extensions.
 */
export function getContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  return ASSET_CONTENT_TYPES[ext] ?? "application/octet-stream"
}

// ---------------------------------------------------------------------------
// Effectful operations
// ---------------------------------------------------------------------------

/**
 * Resolve a path that may be either a file or a directory containing a
 * `runbook.mdx` file. If the path points to a directory, looks for
 * `runbook.mdx` inside it.
 *
 * Returns the resolved absolute file path, or fails with
 * `FileNotFoundError` if the runbook cannot be located.
 */
export const resolveRunbookPath = (
  inputPath: string,
): Effect.Effect<string, FileNotFoundError | FileReadError, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem

    const stat = yield* fs.stat(inputPath)

    if (stat.isDirectory) {
      const fullPath = path.join(inputPath, "runbook.mdx")
      const exists = yield* fs.exists(fullPath)

      if (!exists) {
        return yield* new FileNotFoundError({ path: fullPath })
      }

      return fullPath
    }

    // Already a file path
    return inputPath
  })
