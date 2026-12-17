import { Effect } from "effect"
import type { FileReadError } from "../../errors/index.ts"
import type { FileSystemShape } from "../../services/FileSystem.ts"

const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

const isGitFolder = (part: string): boolean =>
  /^(?:\.git|git~1)[. ]*(?::.*)?$/.test(part.replace(HFS_IGNORED, "").toLowerCase())

export const gitFolderPart = (written: string): string | undefined =>
  written.split(/[/\\]/).find(isGitFolder)

export const gitFolderPartReal = (
  fs: FileSystemShape,
  filePath: string,
  root: string,
): Effect.Effect<string | undefined, FileReadError> =>
  Effect.gen(function* () {
    const real = yield* fs.canonicalPath(filePath)
    const realRoot = yield* fs.canonicalPath(root)
    return gitFolderPart(real.startsWith(realRoot) ? real.slice(realRoot.length) : real)
  })
