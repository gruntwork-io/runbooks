import { useState } from "react"
import type { RepositoryChanges } from "@runbooks/core/protocol"
import { ChangeIcon, changeWord, DiffCard, diffCardId, Proportion } from "./diffCard.tsx"
import { FileTree } from "./fileTree.tsx"
import { KeptCards, KeptTree } from "./pending.tsx"
import type { KeptFile } from "./pendingText.ts"
import { filesInTreeOrder, rowsOf, type TreeNode, treeOf } from "./tree.ts"
import { TreeSplit } from "./treeSplit.tsx"

export const FOLD_CARDS_OVER = 25

export const CLOSE_FOLDERS_OVER = 200

export const changedText = (count: number): string =>
  `${count} changed ${count === 1 ? "file" : "files"}`

const NONE_KEPT: ReadonlyArray<KeptFile> = []

const keptText = (count: number): string =>
  `${count} kept as you changed ${count === 1 ? "it" : "them"}`

export function ChangedFiles({
  changes,
  kept = NONE_KEPT,
  keptCount = kept.length,
}: {
  readonly changes: RepositoryChanges
  readonly kept?: ReadonlyArray<KeptFile>
  readonly keptCount?: number
}) {
  const [cards, setCards] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [folders, setFolders] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const { files } = changes
  if (files.length === 0 && kept.length === 0)
    return (
      <p className="files-note">
        No changes detected. Files changed in the repository will appear here.
      </p>
    )
  const tree = treeOf(files.map(({ path }) => path))
  const byPath = new Map(files.map((file) => [file.path, file]))
  const folded = (path: string) => cards.get(path) ?? files.length > FOLD_CARDS_OVER
  const open = new Set(
    rowsOf(tree, "all").flatMap(({ node }) =>
      node._tag === "Folder" && (folders.get(node.path) ?? files.length <= CLOSE_FOLDERS_OVER)
        ? [node.path]
        : [],
    ),
  )
  const pick = (node: TreeNode) => {
    if (node._tag === "Folder")
      return setFolders(new Map(folders).set(node.path, !open.has(node.path)))
    setSelected(node.path)
    setCards(new Map(cards).set(node.path, false))
    document.getElementById(diffCardId(node.path))?.scrollIntoView({ block: "start" })
  }
  const additions = files.reduce((sum, file) => sum + file.additions, 0)
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0)
  return (
    <section className="files-changed files-with-tree" data-testid="filetree-changed">
      <p className="files-changes-summary">
        <span>{changedText(files.length)}</span>
        {keptCount === 0 ? null : <span>{keptText(keptCount)}</span>}
        <span className="files-additions">{`+${additions}`}</span>
        <span className="files-deletions">{`-${deletions}`}</span>
        <Proportion additions={additions} deletions={deletions} />
      </p>
      {changes.total > files.length ? (
        <p className="files-note">
          {`The repository has ${changes.total} changed files: the panel lists the first ${files.length}.`}
        </p>
      ) : null}
      <TreeSplit
        heading="Changed files"
        tree={
          <>
            {files.length === 0 ? null : (
              <FileTree
                label="Changed files"
                nodes={tree}
                open={open}
                selected={selected}
                onPick={pick}
                icons={
                  new Map(
                    files.map(({ path, change }) => [
                      path,
                      <ChangeIcon key={path} change={change} />,
                    ]),
                  )
                }
                descriptions={new Map(files.map(({ path, change }) => [path, changeWord(change)]))}
              />
            )}
            {kept.length === 0 ? null : (
              <KeptTree kept={kept} selected={selected} onSelect={setSelected} />
            )}
          </>
        }
      >
        {filesInTreeOrder(tree).map((path) => {
          const file = byPath.get(path)
          return file === undefined ? null : (
            <DiffCard
              key={path}
              file={file}
              folded={folded(path)}
              selected={selected === path}
              onFold={() => setCards(new Map(cards).set(path, !folded(path)))}
            />
          )
        })}
        {kept.length === 0 ? null : <KeptCards kept={kept} />}
      </TreeSplit>
    </section>
  )
}
