export type TreeNode =
  | {
      readonly _tag: "Folder"
      readonly name: string
      readonly path: string
      readonly children: ReadonlyArray<TreeNode>
    }
  | { readonly _tag: "File"; readonly name: string; readonly path: string }

interface Building {
  readonly folders: Map<string, Building>
  readonly files: Array<string>
}

export const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name.localeCompare(b.name)

const nodesOf = (building: Building, at: string): ReadonlyArray<TreeNode> => {
  const under = (name: string) => (at === "" ? name : `${at}/${name}`)
  const folders = Array.from(building.folders, ([name, inside]): TreeNode => ({
    _tag: "Folder",
    name,
    path: under(name),
    children: nodesOf(inside, under(name)),
  })).sort(byName)
  const files = building.files
    .map((name): TreeNode => ({ _tag: "File", name, path: under(name) }))
    .sort(byName)
  return [...folders, ...files]
}

export const treeOf = (paths: ReadonlyArray<string>): ReadonlyArray<TreeNode> => {
  const root: Building = { folders: new Map(), files: [] }
  for (const path of paths) {
    const parts = path.split("/")
    const name = parts.pop() ?? path
    let at = root
    for (const part of parts) {
      const next = at.folders.get(part) ?? { folders: new Map(), files: [] }
      at.folders.set(part, next)
      at = next
    }
    at.files.push(name)
  }
  return nodesOf(root, "")
}

export interface TreeRow {
  readonly node: TreeNode
  readonly level: number
  readonly setSize: number
  readonly position: number
}

export const rowsOf = (
  nodes: ReadonlyArray<TreeNode>,
  open: ReadonlySet<string> | "all",
  level = 1,
): ReadonlyArray<TreeRow> =>
  nodes.flatMap((node, index) => {
    const row = { node, level, setSize: nodes.length, position: index + 1 }
    const shown = node._tag === "Folder" && (open === "all" || open.has(node.path))
    return shown ? [row, ...rowsOf(node.children, open, level + 1)] : [row]
  })

export const filesInTreeOrder = (nodes: ReadonlyArray<TreeNode>): ReadonlyArray<string> =>
  rowsOf(nodes, "all").flatMap(({ node }) => (node._tag === "File" ? [node.path] : []))
