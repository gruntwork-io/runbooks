import { Effect, Stream } from "effect"
import type { FileSystemShape } from "../services/FileSystem.ts"
import { testFileSystem } from "./TestFileSystem.ts"

const folded = (path: string): string => path.normalize("NFD").toLowerCase()

/** The in-memory file system with names that fold case and Unicode normalization: Linux CI's is case-sensitive, so a test of one that folds goes through this. */
export const caseFoldingFileSystem = (
  files: Record<string, string | Uint8Array> = {},
  folders: ReadonlyArray<string> = [],
): FileSystemShape => {
  const inner = testFileSystem(files, folders)
  const named = (path: string): string => {
    const key = folded(path)
    return (
      Object.keys(files).find((file) => folded(file) === key) ??
      folders.find((folder) => folded(folder) === key) ??
      path
    )
  }
  return {
    ...inner,
    readFile: (path) => Effect.suspend(() => inner.readFile(named(path))),
    readFileUpTo: (path, maxBytes) =>
      Effect.suspend(() => inner.readFileUpTo(named(path), maxBytes)),
    readFileBuffer: (path) => Effect.suspend(() => inner.readFileBuffer(named(path))),
    readFileRange: (path, start, end) =>
      Stream.suspend(() => inner.readFileRange(named(path), start, end)),
    stat: (path) => Effect.suspend(() => inner.stat(named(path))),
    exists: (path) => Effect.suspend(() => inner.exists(named(path))),
    writeFile: (path, content, options) =>
      Effect.suspend(() => inner.writeFile(named(path), content, options)),
    copyFile: (source, destination) =>
      Effect.suspend(() => inner.copyFile(named(source), named(destination))),
    rm: (path, options) => Effect.suspend(() => inner.rm(named(path), options)),
  }
}
