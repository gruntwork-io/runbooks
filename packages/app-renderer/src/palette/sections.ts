import type { DocumentView } from "@runbooks/core/protocol"
import { pageOf } from "../byClass.ts"

type TreeNode = DocumentView["tree"]

export interface Section {
  readonly id: string
  readonly level: number
  readonly text: string
  readonly page?: number
}

export interface Sections {
  readonly list: ReadonlyArray<Section>
  readonly ids: ReadonlyMap<TreeNode, string>
}

const sectionId = (place: number): string => `runbook-section-${place}`

const ELEMENT_LEVELS: ReadonlyMap<string, number> = new Map(
  [1, 2, 3, 4, 5, 6].map((level) => [`h${level}`, level]),
)

function levelOf(node: TreeNode): number | undefined {
  if (node.type === "heading") {
    const depth = node["depth"]
    return typeof depth === "number" && ELEMENT_LEVELS.has(`h${depth}`) ? depth : undefined
  }
  if (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") return undefined
  const name = node["name"]
  return typeof name === "string" ? ELEMENT_LEVELS.get(name) : undefined
}

export function textOf(node: TreeNode): string {
  const value = node["value"]
  if (
    (node.type === "text" || node.type === "inlineCode" || node.type === "html") &&
    typeof value === "string"
  )
    return value
  return (node.children ?? []).map(textOf).join("")
}

export function sectionsOf(document: Pick<DocumentView, "tree" | "blocks">): Sections {
  const list: Section[] = []
  const ids = new Map<TreeNode, string>()
  const visit = (node: TreeNode, page: number | undefined) => {
    if (node.type === "block") {
      const index = node["index"]
      const block = typeof index === "number" ? document.blocks[index] : undefined
      if (block !== undefined && pageOf(block) === undefined) return
      for (const child of node.children ?? []) visit(child, block?.index ?? page)
      return
    }
    const level = levelOf(node)
    if (level === undefined) {
      for (const child of node.children ?? []) visit(child, page)
      return
    }
    const text = textOf(node).trim()
    if (text === "") return
    const id = sectionId(list.length)
    list.push({ id, level, text, ...(page === undefined ? {} : { page }) })
    ids.set(node, id)
  }
  visit(document.tree, undefined)
  return { list, ids }
}
