/**
 * The Files panel's Changed files view of a repository, as today's
 * (web/src/components/artifacts/workspace/ChangedFilesView.tsx), from
 * what the engine read (`GetRepositoryChanges`): how many files changed
 * and their lines added and deleted, a tree of the changed files, and each
 * file's card with its diff. Picking a file in the tree opens its card and
 * scrolls to it.
 */
import { useState } from "react"
import type { RepositoryChanges } from "@runbooks/core/protocol"
import { ChangeIcon, changeWord, DiffCard, diffCardId, Proportion } from "./diffCard.tsx"
import { FileTree } from "./fileTree.tsx"
import { filesInTreeOrder, rowsOf, type TreeNode, treeOf } from "./tree.ts"

/** Past this many files, every card starts folded, as today's. */
export const FOLD_CARDS_OVER = 25

/** Past this many files, every folder of the tree starts closed, as today's. */
export const CLOSE_FOLDERS_OVER = 200

/** "1 changed file", "3 changed files". */
export const changedText = (count: number): string =>
  `${count} changed ${count === 1 ? "file" : "files"}`

export function ChangedFiles({ changes }: { readonly changes: RepositoryChanges }) {
  // What the person folded or opened, by path; the rest are as they start.
  const [cards, setCards] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [folders, setFolders] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const { files } = changes
  if (files.length === 0)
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
    <section className="files-changed" data-testid="filetree-changed">
      <p className="files-changes-summary">
        <span>{changedText(files.length)}</span>
        <span className="files-additions">{`+${additions}`}</span>
        <span className="files-deletions">{`-${deletions}`}</span>
        <Proportion additions={additions} deletions={deletions} />
      </p>
      {changes.total > files.length ? (
        <p className="files-note">
          {`The repository has ${changes.total} changed files: the panel lists the first ${files.length}.`}
        </p>
      ) : null}
      <FileTree
        label="Changed files"
        nodes={tree}
        open={open}
        selected={selected}
        onPick={pick}
        icons={
          new Map(
            files.map(({ path, change }) => [path, <ChangeIcon key={path} change={change} />]),
          )
        }
        descriptions={new Map(files.map(({ path, change }) => [path, changeWord(change)]))}
      />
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
    </section>
  )
}
