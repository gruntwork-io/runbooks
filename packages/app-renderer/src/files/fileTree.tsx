/**
 * A Files panel tree of files and folders: each a tree item, a folder's
 * files shown while it is open, a file picked by click, Enter or Space,
 * and a folder opened and closed by those or the arrow keys.
 */
import { ChevronRight, File as FileIcon, Folder, FolderOpen } from "lucide-react"
import type { ReactNode } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { ScriptText } from "../scriptText.tsx"
import { rowsOf, type TreeNode } from "./tree.ts"

export function FileTree({
  label,
  nodes,
  open,
  selected,
  onPick,
  icons,
  descriptions,
  badges,
  dimmed,
}: {
  /** The tree's name. */
  readonly label: string
  readonly nodes: ReadonlyArray<TreeNode>
  /** The folders open, by path. */
  readonly open: ReadonlySet<string>
  /** The file picked, by path. */
  readonly selected: string | undefined
  /** A folder to open or close, or a file to pick. */
  readonly onPick: (node: TreeNode) => void
  /** A file's icon, by path: a file without one has today's plain file icon. */
  readonly icons?: ReadonlyMap<string, ReactNode>
  /** What a tree item's description says of it, by path. */
  readonly descriptions?: ReadonlyMap<string, string>
  /** What shows after an item's name, by path: a generated file's review mark. */
  readonly badges?: ReadonlyMap<string, ReactNode>
  /** The items shown dimmed, by path: what git ignores, as today's panel. */
  readonly dimmed?: ReadonlySet<string>
}) {
  return (
    <ul className="files-tree" role="tree" aria-label={label}>
      {rowsOf(nodes, open).map(({ node, level, setSize, position }) => (
        <li
          key={node.path}
          role="treeitem"
          aria-label={markedOneLine(node.name)}
          aria-description={descriptions?.get(node.path)}
          aria-level={level}
          aria-setsize={setSize}
          aria-posinset={position}
          aria-expanded={node._tag === "Folder" ? open.has(node.path) : undefined}
          aria-selected={node._tag === "File" ? selected === node.path : undefined}
          data-dimmed={dimmed?.has(node.path) === true ? "" : undefined}
          tabIndex={0}
          style={{ paddingLeft: `${(level - 1) * 0.875 + 0.25}rem` }}
          onClick={() => onPick(node)}
          onKeyDown={(event) => {
            const folder = node._tag === "Folder"
            const opens =
              event.key === "Enter" ||
              event.key === " " ||
              (folder && event.key === (open.has(node.path) ? "ArrowLeft" : "ArrowRight"))
            if (!opens) return
            event.preventDefault()
            onPick(node)
          }}
        >
          {node._tag === "Folder" ? (
            <>
              <ChevronRight aria-hidden data-open={open.has(node.path) ? "" : undefined} />
              {open.has(node.path) ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}
            </>
          ) : (
            (icons?.get(node.path) ?? <FileIcon aria-hidden />)
          )}
          <span>
            <ScriptText text={node.name} oneLine />
          </span>
          {badges?.get(node.path)}
        </li>
      ))}
    </ul>
  )
}
