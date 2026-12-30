import { Effect, Order, Semaphore } from "effect"
import type {
  EngineClient,
  Repository,
  RepositoryChanges,
  RepositoryFile,
  RepositoryFolder,
  SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { makeStore, type Store } from "../store.ts"
import { goneLine } from "./repositories.ts"
import { byName, type TreeNode } from "./tree.ts"

export type FolderRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly folder: RepositoryFolder }
  | { readonly _tag: "Failed"; readonly message: string }

export type FileRead =
  | { readonly _tag: "Reading"; readonly path: string }
  | { readonly _tag: "Read"; readonly file: RepositoryFile }
  | { readonly _tag: "Failed"; readonly path: string; readonly message: string }

export interface AllFiles {
  readonly folders: ReadonlyMap<string, FolderRead>
  readonly open: ReadonlySet<string>
  readonly picked?: FileRead
}

export const pickedPath = (read: FileRead): string =>
  read._tag === "Read" ? read.file.path : read.path

const NO_FOLDER = failureLines(", so the panel can't list the repository's files")
const NO_FILE = failureLines(", so the panel can't show the file")

export const readFolder = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  path: string,
  live: LiveStore,
): Effect.Effect<FolderRead> =>
  engine.GetRepositoryFolder({ session, block, ...(path === "" ? {} : { path }) }).pipe(
    Effect.map((folder): FolderRead => ({ _tag: "Read", folder })),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed<FolderRead>({ _tag: "Failed", message: NO_FOLDER.unanswered(error) }),
      UnknownSession: () =>
        Effect.succeed<FolderRead>({ _tag: "Failed", message: NO_FOLDER.closed }),
      Forbidden: (error) =>
        Effect.succeed<FolderRead>({
          _tag: "Failed",
          message: NO_FOLDER.refused(error.command),
        }),
      NoRepository: () =>
        Effect.succeed<FolderRead>({ _tag: "Failed", message: goneLine(live, block) }),
      RepositoryUnreadable: (error) =>
        Effect.succeed<FolderRead>({ _tag: "Failed", message: error.message }),
    }),
    catchUnlessInterrupted((cause) =>
      Effect.succeed<FolderRead>({ _tag: "Failed", message: NO_FOLDER.failed(cause) }),
    ),
  )

export const readFile = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  path: string,
  live: LiveStore,
): Effect.Effect<FileRead> => {
  const failed = (message: string) => Effect.succeed<FileRead>({ _tag: "Failed", path, message })
  return engine.GetRepositoryFile({ session, block, path }).pipe(
    Effect.map((file): FileRead => ({ _tag: "Read", file })),
    Effect.catchTags({
      RpcClientError: (error) => failed(NO_FILE.unanswered(error)),
      UnknownSession: () => failed(NO_FILE.closed),
      Forbidden: (error) => failed(NO_FILE.refused(error.command)),
      NoRepository: () => failed(goneLine(live, block)),
    }),
    catchUnlessInterrupted((cause) => failed(NO_FILE.failed(cause))),
  )
}

export const changedKey = (changes: RepositoryChanges): string =>
  JSON.stringify([changes.total, changes.files])

export const shownFolders = (open: ReadonlySet<string>): ReadonlySet<string> =>
  new Set([
    "",
    ...Array.from(open)
      .filter((path) =>
        path
          .split("/")
          .slice(0, -1)
          .every((_, i, parts) => open.has(parts.slice(0, i + 1).join("/"))),
      )
      .sort(Order.String),
  ])

const FOLDER_READS = 4

export type AllFilesStore = Store<AllFiles> & {
  readonly start: () => () => void
  readonly open: (path: string) => void
  readonly close: (path: string) => void
  readonly pick: (path: string) => void
  readonly follow: (key: string) => void
}

export function makeAllFilesStore(
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  key: string,
  live: LiveStore,
): AllFilesStore {
  const store = makeStore<AllFiles>({ folders: new Map(), open: new Set() })
  let seen = key
  let stopped = true
  const stale = new Set<string>()
  const pool = Semaphore.makeUnsafe(FOLDER_READS)
  const reading = new Map<string, { readonly interrupt: () => void }>()

  const run = <A>(slot: string, read: Effect.Effect<A>, done: (value: A) => void) => {
    const superseded = reading.get(slot)
    const fiber = Effect.runFork(read)
    const mine = { interrupt: () => fiber.interruptUnsafe() }
    reading.set(slot, mine)
    // interruptUnsafe may run its observer at once: this read is in the slot before it.
    superseded?.interrupt()
    fiber.addObserver((exit) => {
      if (reading.get(slot) !== mine) return
      reading.delete(slot)
      if (exit._tag === "Success") done(exit.value)
    })
  }

  const setFolder = (path: string, read: FolderRead) => {
    const folders = new Map(store.get().folders)
    folders.set(path, read)
    store.set({ ...store.get(), folders })
  }
  const listFolder = (path: string) => {
    stale.delete(path)
    run(
      `folder:${path}`,
      pool.withPermits(1)(readFolder(engine, session, block, path, live)),
      (read) => setFolder(path, read),
    )
  }
  const showing = (before: ReadonlySet<string>) => {
    for (const path of shownFolders(store.get().open)) {
      if (before.has(path)) continue
      if (!store.get().folders.has(path)) setFolder(path, { _tag: "Reading" })
      else if (!stale.has(path)) continue
      listFolder(path)
    }
  }
  const setOpen = (open: ReadonlySet<string>) => store.set({ ...store.get(), open })
  const readPicked = (path: string) =>
    run(`file`, readFile(engine, session, block, path, live), (picked) =>
      store.set({ ...store.get(), picked }),
    )

  return {
    get: store.get,
    subscribe: store.subscribe,
    start: () => {
      stopped = false
      if (!store.get().folders.has("")) setFolder("", { _tag: "Reading" })
      listFolder("")
      return () => {
        stopped = true
        for (const one of reading.values()) one.interrupt()
        reading.clear()
      }
    },
    open: (path) => {
      const { open } = store.get()
      if (stopped || open.has(path)) return
      const before = shownFolders(open)
      setOpen(new Set([...open, path]))
      showing(before)
    },
    close: (path) => {
      const open = new Set(store.get().open)
      if (open.delete(path)) setOpen(open)
    },
    pick: (path) => {
      if (stopped) return
      const { picked } = store.get()
      if (picked === undefined || pickedPath(picked) !== path)
        store.set({ ...store.get(), picked: { _tag: "Reading", path } })
      readPicked(path)
    },
    follow: (next) => {
      if (next === seen) return
      seen = next
      if (stopped) return
      const shown = shownFolders(store.get().open)
      for (const path of store.get().folders.keys())
        if (shown.has(path)) listFolder(path)
        else stale.add(path)
      const { picked } = store.get()
      if (picked !== undefined) readPicked(pickedPath(picked))
    },
  }
}

export const treeOfFolders = (
  folders: ReadonlyMap<string, FolderRead>,
  at = "",
): ReadonlyArray<TreeNode> => {
  const read = folders.get(at)
  if (read?._tag !== "Read") return []
  const under = (name: string) => (at === "" ? name : `${at}/${name}`)
  const nodes = read.folder.entries.map(({ name, kind }): TreeNode =>
    kind === "folder"
      ? { _tag: "Folder", name, path: under(name), children: treeOfFolders(folders, under(name)) }
      : { _tag: "File", name, path: under(name) },
  )
  return [
    ...nodes.filter((node) => node._tag === "Folder").sort(byName),
    ...nodes.filter((node) => node._tag === "File").sort(byName),
  ]
}

export const ignoredIn = (folders: ReadonlyMap<string, FolderRead>): ReadonlySet<string> =>
  new Set(
    Array.from(folders, ([at, read]) =>
      read._tag === "Read"
        ? read.folder.entries.flatMap(({ name, ignored }) =>
            ignored === true ? [at === "" ? name : `${at}/${name}`] : [],
          )
        : [],
    ).flat(),
  )
