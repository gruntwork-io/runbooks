import { useContext, useEffect, useState, useSyncExternalStore } from "react"
import type { EngineClient, Repository, SessionId } from "@runbooks/core/protocol"
import { FollowingContext } from "../following.ts"
import {
  type AllFiles,
  type FileRead,
  ignoredIn,
  makeAllFilesStore,
  pickedPath,
  shownFolders,
  treeOfFolders,
} from "./allFiles.ts"
import { FileCard } from "./fileCard.tsx"
import { FileTree } from "./fileTree.tsx"
import type { TreeNode } from "./tree.ts"
import { TreeSplit } from "./treeSplit.tsx"

const IGNORED = "Ignored by git"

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
  readonly changed: string
}) {
  const { live } = useContext(FollowingContext)
  const [store] = useState(() =>
    makeAllFilesStore(engine, session, repository.block, changed, live),
  )
  useEffect(() => store.start(), [store])
  useEffect(() => store.follow(changed), [store, changed])
  const files = useSyncExternalStore(store.subscribe, store.get, store.get)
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
    if (files.open.has(node.path)) store.close(node.path)
    else store.open(node.path)
  }
  const ignored = ignoredIn(files.folders)
  return (
    <TreeSplit
      heading="All files"
      tree={
        <FileTree
          label="All files"
          nodes={treeOfFolders(files.folders)}
          open={files.open}
          selected={files.picked === undefined ? undefined : pickedPath(files.picked)}
          onPick={pick}
          dimmed={ignored}
          descriptions={new Map(Array.from(ignored, (path) => [path, IGNORED]))}
        />
      }
    >
      <FolderNotes files={files} />
      <Picked picked={files.picked} />
    </TreeSplit>
  )
}

function FolderNotes({ files }: { readonly files: AllFiles }) {
  const open = shownFolders(files.open)
  const shown = Array.from(files.folders).filter(([path]) => open.has(path))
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
      return (
        <FileCard
          id={PICKED_ID}
          file={picked.file}
          colour={{ page: picked }}
          copies="pathInRepository"
        />
      )
    default: {
      const unhandled: never = picked
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}
