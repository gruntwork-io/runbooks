/**
 * The runbook's sections, which the command palette's Jump to section
 * lists: the headings written in the runbook's markdown, `#` lines and
 * `<h1>` to `<h6>` elements, in document order, outside every block but a
 * page (`DocumentBlock.page`). A heading in any other block's markdown is
 * that block's, as one in a note is, and today's palette leaves it out
 * too. A heading with no text is no section.
 *
 * Read from the document (`DocumentView.tree` and `blocks`), so it names
 * no block. Each section has an element id, which the walk gives its
 * heading (`Markdown`'s `sections`), for a jump to scroll to.
 */
import type { DocumentView } from "@runbooks/core/protocol"
import { pageOf } from "../byClass.ts"

type TreeNode = DocumentView["tree"]

export interface Section {
  /** The element id of its heading. */
  readonly id: string
  /** 1 to 6, as `<h1>` to `<h6>`. */
  readonly level: number
  /** Its text, trimmed. */
  readonly text: string
  /** The place in `DocumentView.blocks` of the page it is on; absent outside every page. */
  readonly page?: number
}

export interface Sections {
  /** In document order. */
  readonly list: ReadonlyArray<Section>
  /** Each section's element id, by its heading's node: what the walk gives the heading. */
  readonly ids: ReadonlyMap<TreeNode, string>
}

/** The element id of the section at `place` in the runbook, apart from a frame's (`frameId`). */
const sectionId = (place: number): string => `runbook-section-${place}`

const ELEMENT_LEVELS: ReadonlyMap<string, number> = new Map(
  [1, 2, 3, 4, 5, 6].map((level) => [`h${level}`, level]),
)

/** The level of the heading `node` is, if it is one the walk draws as a heading. */
function levelOf(node: TreeNode): number | undefined {
  if (node.type === "heading") {
    const depth = node["depth"]
    return typeof depth === "number" && ELEMENT_LEVELS.has(`h${depth}`) ? depth : undefined
  }
  if (node.type !== "mdxJsxFlowElement" && node.type !== "mdxJsxTextElement") return undefined
  const name = node["name"]
  return typeof name === "string" ? ELEMENT_LEVELS.get(name) : undefined
}

/** The text `node` shows: its text, code and raw HTML, which the walk draws as text. */
function textOf(node: TreeNode): string {
  const value = node["value"]
  if (
    (node.type === "text" || node.type === "inlineCode" || node.type === "html") &&
    typeof value === "string"
  )
    return value
  return (node.children ?? []).map(textOf).join("")
}

/** The runbook's sections, from its tree and blocks. */
export function sectionsOf(document: Pick<DocumentView, "tree" | "blocks">): Sections {
  const list: Section[] = []
  const ids = new Map<TreeNode, string>()
  const visit = (node: TreeNode, page: number | undefined) => {
    if (node.type === "block") {
      const index = node["index"]
      const block = typeof index === "number" ? document.blocks[index] : undefined
      // The walk draws an unknown block's markdown as the runbook's.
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
