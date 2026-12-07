/**
 * The Files panel's All files tab, as the window keeps it for one
 * repository: each of its folders the engine listed (`GetRepositoryFolder`)
 * as the person opened it, the top first, which are open, and the file the
 * person picked (`GetRepositoryFile`). When the repository changes, as the
 * Changed files the window polls say, it reads again the file and each
 * folder shown, keeping what it shows until the new answer, and a folder
 * not shown as it opens again. It never reads the disk itself.
 */
import { Effect, Semaphore } from "effect"
import type {
  EngineClient,
  Repository,
  RepositoryChanges,
  RepositoryFile,
  RepositoryFolder,
  SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { makeStore, type Store } from "../store.ts"
import { byName, type TreeNode } from "./tree.ts"

/** What the tab has of one folder. */
export type FolderRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly folder: RepositoryFolder }
  | { readonly _tag: "Failed"; readonly message: string }

/** What the tab has of the file picked. */
export type FileRead =
  | { readonly _tag: "Reading"; readonly path: string }
  | { readonly _tag: "Read"; readonly file: RepositoryFile }
  | { readonly _tag: "Failed"; readonly path: string; readonly message: string }

export interface AllFiles {
  /** Each folder asked for, by its path in the repository: `""` for the top. */
  readonly folders: ReadonlyMap<string, FolderRead>
  /** The folders open, by path: none at first. */
  readonly open: ReadonlySet<string>
  /** The file picked, absent until the person picks one. */
  readonly picked?: FileRead
}

/** The path of a picked file's read. */
export const pickedPath = (read: FileRead): string =>
  read._tag === "Read" ? read.file.path : read.path

const NO_FOLDER = failureLines(", so the panel can't list the repository's files")
const NO_FILE = failureLines(", so the panel can't show the file")

/** Reset, or running again, since the panel showed it. */
const gone = (block: Repository["block"]) =>
  `${block} has no repository now: it was reset, or runs again.`

/** One read of a folder of `block`'s repository: the top when `path` is "". */
export const readFolder = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  path: string,
): Effect.Effect<FolderRead> =>
  engine.GetRepositoryFolder({ session, block, ...(path === "" ? {} : { path }) }).pipe(
    Effect.map((folder): FolderRead => ({ _tag: "Read", folder })),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed<FolderRead>({ _tag: "Failed", message: NO_FOLDER.unanswered(error) }),
      UnknownSession: () =>
        Effect.succeed<FolderRead>({ _tag: "Failed", message: NO_FOLDER.closed }),
      Forbidden: () =>
        Effect.succeed<FolderRead>({
          _tag: "Failed",
          message: NO_FOLDER.refused("a read of a repository's folders"),
        }),
      NoRepository: () => Effect.succeed<FolderRead>({ _tag: "Failed", message: gone(block) }),
      RepositoryUnreadable: (error) =>
        Effect.succeed<FolderRead>({ _tag: "Failed", message: error.message }),
    }),
    catchUnlessInterrupted((cause) =>
      Effect.succeed<FolderRead>({ _tag: "Failed", message: NO_FOLDER.failed(cause) }),
    ),
  )

/** One read of the file at `path` in `block`'s repository. */
export const readFile = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  path: string,
): Effect.Effect<FileRead> => {
  const failed = (message: string) => Effect.succeed<FileRead>({ _tag: "Failed", path, message })
  return engine.GetRepositoryFile({ session, block, path }).pipe(
    Effect.map((file): FileRead => ({ _tag: "Read", file })),
    Effect.catchTags({
      RpcClientError: (error) => failed(NO_FILE.unanswered(error)),
      UnknownSession: () => failed(NO_FILE.closed),
      Forbidden: () => failed(NO_FILE.refused("a read of a repository's files")),
      NoRepository: () => failed(gone(block)),
    }),
    catchUnlessInterrupted((cause) => failed(NO_FILE.failed(cause))),
  )
}

/**
 * What changed in the repository, as far as the tab is concerned: each
 * changed file's path, kind and lines, so an edit to a file already
 * changed counts too. An edit git ignores changes none of it.
 */
export const changedKey = (changes: RepositoryChanges): string =>
  JSON.stringify([changes.total, changes.files])

/**
 * The folders the tree shows the entries of, in path order, so a folder
 * comes before those in it: the top, and each folder open in a folder
 * shown. One open in a closed folder is not.
 */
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
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  ])

/** How many folders the tab asks the engine to list at once. */
const FOLDER_READS = 4

export type AllFilesStore = Store<AllFiles> & {
  /** Lists the top folder, until the function it returns is called. */
  readonly start: () => () => void
  /**
   * Opens the folder at `path`, listing each folder that opening it shows
   * that the tab has not listed since the repository last changed.
   */
  readonly open: (path: string) => void
  /** Closes the folder at `path`: what it shows is listed again only as it opens again. */
  readonly close: (path: string) => void
  /** Reads the file at `path` now, keeping what it shows of it until the answer. */
  readonly pick: (path: string) => void
  /** Reads each folder shown and the file picked again, when `key` (`changedKey`) isn't the last one seen. */
  readonly follow: (key: string) => void
}

/** The All files tab of `block`'s repository, `key` its changes as they are now. */
export function makeAllFilesStore(
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  key: string,
): AllFilesStore {
  const store = makeStore<AllFiles>({ folders: new Map(), open: new Set() })
  let seen = key
  let stopped = true
  // Folders listed before the repository last changed, not listed since:
  // each is listed again as it is shown again.
  const stale = new Set<string>()
  const pool = Semaphore.makeUnsafe(FOLDER_READS)
  // The read out for each folder ("folder:" and its path) and for the file
  // ("file"): a new read of one interrupts the one before.
  const reading = new Map<string, { readonly interrupt: () => void }>()

  /** Runs `read` for `slot`, giving its answer to `done` unless another read of the slot followed it. */
  const run = <A>(slot: string, read: Effect.Effect<A>, done: (value: A) => void) => {
    const superseded = reading.get(slot)
    const fiber = Effect.runFork(read)
    const mine = { interrupt: () => fiber.interruptUnsafe() }
    reading.set(slot, mine)
    // Interrupted after this read is out: its observer, which may run at
    // once, finds this read in the slot and leaves it alone.
    superseded?.interrupt()
    fiber.addObserver((exit) => {
      if (reading.get(slot) !== mine) return
      reading.delete(slot)
      // Stopping interrupts each read out, so none answers after it.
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
    run(`folder:${path}`, pool.withPermits(1)(readFolder(engine, session, block, path)), (read) =>
      setFolder(path, read),
    )
  }
  /** Lists each folder shown now that wasn't before, unless it is listed and fresh. */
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
    run(`file`, readFile(engine, session, block, path), (picked) =>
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
      // Another file shows as read for the first time; the same one stays as it was.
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

/** The tree the tab shows: each folder listed, its folders first, then its files, by name. */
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

/** Each entry git ignores, by its path, in the folders listed. */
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
