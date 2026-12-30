import type { RunbookDocument } from "./document.ts"
import type { TreeNode } from "./tree.ts"
import { holdsAction } from "./valueTemplate.ts"

function firstHeading(node: TreeNode): TreeNode | undefined {
  if ((node.type === "heading" && node["depth"] === 1) || node["name"] === "h1") return node
  if (node.type === "block") return undefined
  for (const child of node.children ?? []) {
    const found = firstHeading(child)
    if (found !== undefined) return found
  }
  return undefined
}

function textIn(node: TreeNode, code: (value: string) => string): string {
  if (node.type === "block") return ""
  if (node.type === "break" || node["name"] === "br") return " "
  const value = node["value"]
  if (typeof value === "string")
    return node.type === "inlineCode" ? code(value) : node.type === "text" ? value : ""
  return (node.children ?? []).map((child) => textIn(child, code)).join("")
}

export function runbookTitleOf({
  frontMatter: { title },
  tree,
}: Pick<RunbookDocument, "frontMatter" | "tree">): string | undefined {
  if (title?.trim()) return title
  const heading = firstHeading(tree)
  if (heading === undefined || holdsAction(textIn(heading, () => " "))) return undefined
  return (
    textIn(heading, (value) => value)
      .replace(/\s+/g, " ")
      .trim() || undefined
  )
}
