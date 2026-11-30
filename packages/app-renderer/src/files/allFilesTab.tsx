/**
 * A repository's All files tab, as today's (RepositoryFileBrowser.tsx): a
 * tree of its files, folders closed at first and listed as the person
 * opens them, what git ignores dimmed, and the file picked, read from the
 * engine. Each folder and the file picked are read again as what changed
 * in the repository does (allFiles.ts).
 */
import { useEffect, useState, useSyncExternalStore } from "react"
import type { EngineClient, Repository, SessionId } from "@runbooks/core/protocol"
import {
  type AllFiles,
  type FileRead,
  ignoredIn,
  makeAllFilesStore,
  pickedPath,
  treeOfFolders,
} from "./allFiles.ts"
import { FileCard } from "./fileCard.tsx"
import { FileTree } from "./fileTree.tsx"
import type { TreeNode } from "./tree.ts"

/** What an ignored entry's tree item says of it. */
const IGNORED = "Ignored by git"

/** The id of the picked file's card, which picking it scrolls to. */
const PICKED_ID = "repository-file-picked"

export function AllFilesTab({
  engine,
  session,
  repository,
  changed,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly repository: Repository
  /** What changed in the repository, as `changedKey` gives it: the tab reads again as it does. */
  readonly changed: string
}) {
  const [store] = useState(() => makeAllFilesStore(engine, session, repository.block, changed))
  useEffect(() => store.start(), [store])
  useEffect(() => store.follow(changed), [store, changed])
  const files = useSyncExternalStore(store.subscribe, store.get, store.get)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const top = files.folders.get("")
  if (top === undefined || top._tag === "Reading")
    return <p className="files-note">Reading the repository's files.</p>
  if (top._tag === "Failed")
    return (
      <p className="files-note" role="alert">
        {top.message}
      </p>
    )
  if (top.folder.entries.length === 0)
    return <p className="files-note">The repository has no files.</p>

  const pick = (node: TreeNode) => {
    if (node._tag === "File") {
      store.pick(node.path)
      document.getElementById(PICKED_ID)?.scrollIntoView({ block: "start" })
      return
    }
    const next = new Set(open)
    if (!next.delete(node.path)) {
      next.add(node.path)
      store.open(node.path)
    }
    setOpen(next)
  }
  const ignored = ignoredIn(files.folders)
  return (
    <>
      <FileTree
        label="All files"
        nodes={treeOfFolders(files.folders)}
        open={open}
        selected={files.picked === undefined ? undefined : pickedPath(files.picked)}
        onPick={pick}
        dimmed={ignored}
        descriptions={new Map(Array.from(ignored, (path) => [path, IGNORED]))}
      />
      <FolderNotes files={files} open={open} />
      <Picked picked={files.picked} />
    </>
  )
}

/** What the tab says of the folders open that it couldn't list, or lists only the first entries of. */
function FolderNotes({
  files,
  open,
}: {
  readonly files: AllFiles
  readonly open: ReadonlySet<string>
}) {
  const shown = Array.from(files.folders).filter(([path]) => path === "" || open.has(path))
  return (
    <>
      {shown.map(([path, read]) =>
        read._tag === "Failed" ? (
          <p key={path} className="files-note" role="alert">
            {read.message}
          </p>
        ) : read._tag === "Read" && read.folder.truncated === true ? (
          <p key={path} className="files-note">
            {`${path === "" ? "The repository's top folder" : path} holds more: the panel lists its first ${read.folder.entries.length} entries.`}
          </p>
        ) : null,
      )}
    </>
  )
}

/** The file picked: its card, or that it is being read, or why it can't be. */
function Picked({ picked }: { readonly picked: FileRead | undefined }) {
  if (picked === undefined) return <p className="files-note">Select a file to view its contents.</p>
  switch (picked._tag) {
    case "Reading":
      return (
        <p className="files-note" id={PICKED_ID}>
          {`Reading ${picked.path}.`}
        </p>
      )
    case "Failed":
      return (
        <p className="files-note" id={PICKED_ID} role="alert">
          {picked.message}
        </p>
      )
    case "Read":
      return <FileCard id={PICKED_ID} file={picked.file} />
    default: {
      const unhandled: never = picked
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}
