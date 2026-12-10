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
  readonly label: string
  readonly nodes: ReadonlyArray<TreeNode>
  readonly open: ReadonlySet<string>
  readonly selected: string | undefined
  readonly onPick: (node: TreeNode) => void
  readonly icons?: ReadonlyMap<string, ReactNode>
  readonly descriptions?: ReadonlyMap<string, string>
  readonly badges?: ReadonlyMap<string, ReactNode>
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
