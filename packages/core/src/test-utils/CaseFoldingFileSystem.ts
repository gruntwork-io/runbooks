import { Effect, Stream } from "effect"
import type { FileSystemShape } from "../services/FileSystem.ts"
import { testFileSystem } from "./TestFileSystem.ts"

const folded = (path: string): string => path.normalize("NFD").toLowerCase()

const ancestors = (path: string): string[] => {
  const up: string[] = []
  for (let cut = path.lastIndexOf("/"); cut > 0; cut = path.lastIndexOf("/", cut - 1))
    up.push(path.slice(0, cut))
  return up
}

/** The in-memory file system with names that fold case and Unicode normalization: Linux CI's is case-sensitive, so a test of one that folds goes through this. */
export const caseFoldingFileSystem = (
  files: Record<string, string | Uint8Array> = {},
  folders: ReadonlyArray<string> = [],
): FileSystemShape => {
  const inner = testFileSystem(files, folders)
  const made = new Set(folders)
  const names = (): string[] => {
    const filed = Object.keys(files)
    return [...filed, ...made, ...filed.flatMap(ancestors)]
  }
  const named = (path: string): string => {
    const key = folded(path)
    const exact = names().find((name) => folded(name) === key)
    if (exact !== undefined) return exact
    const cut = path.lastIndexOf("/")
    return cut > 0 ? named(path.slice(0, cut)) + path.slice(cut) : path
  }
  const forgotten = (path: string) => {
    for (const name of made) if (name === path || name.startsWith(`${path}/`)) made.delete(name)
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
    isSymbolicLink: (path) => Effect.suspend(() => inner.isSymbolicLink(named(path))),
    readdir: (path) => Effect.suspend(() => inner.readdir(named(path))),
    readdirWithTypes: (path) => Effect.suspend(() => inner.readdirWithTypes(named(path))),
    realpath: (path) => Effect.suspend(() => inner.realpath(named(path))),
    writeFile: (path, content, options) =>
      Effect.suspend(() => inner.writeFile(named(path), content, options)),
    appendFile: (path, content) => Effect.suspend(() => inner.appendFile(named(path), content)),
    mkdir: (path, options) =>
      Effect.suspend(() => {
        const at = named(path)
        return Effect.tap(inner.mkdir(at, options), () =>
          Effect.sync(() => {
            made.add(at)
            if (options?.recursive === true) for (const up of ancestors(at)) made.add(up)
          }),
        )
      }),
    mkdtemp: (prefix) =>
      Effect.tap(inner.mkdtemp(prefix), (path) => Effect.sync(() => made.add(path))),
    copyFile: (source, destination) =>
      Effect.suspend(() => inner.copyFile(named(source), named(destination))),
    rm: (path, options) =>
      Effect.suspend(() => {
        const at = named(path)
        return Effect.tap(inner.rm(at, options), () => Effect.sync(() => forgotten(at)))
      }),
    isContainedInReal: (filePath, container) =>
      Effect.suspend(() => inner.isContainedInReal(named(filePath), named(container))),
    walk: (dir) =>
      Stream.suspend(() => {
        const at = named(dir)
        return Stream.map(inner.walk(at), (entry) => ({
          ...entry,
          path: dir + entry.path.slice(at.length),
        }))
      }),
  }
}
