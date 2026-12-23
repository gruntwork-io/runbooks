import type { DocumentView, ShownView } from "@runbooks/core/protocol"
import { holdsSections, pageOf } from "../byClass.ts"

type TreeNode = DocumentView["tree"]

export interface Section {
  readonly id: string
  readonly level: number
  readonly text: string
  readonly page?: number
  /** The display blocks around it, but for its chapter. */
  readonly within?: ReadonlyArray<number>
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

interface Around {
  readonly page?: number
  readonly within: ReadonlyArray<number>
  /** Whether a block that isn't a chapter is around, which gives an id of the other form. */
  readonly inPart: boolean
}

export function sectionsOf(document: Pick<DocumentView, "tree" | "blocks">): Sections {
  const list: Section[] = []
  const ids = new Map<TreeNode, string>()
  // Counted apart, so a heading in a part doesn't renumber the others.
  let plain = 0
  let parts = 0
  const visit = (node: TreeNode, around: Around, atRoot: boolean) => {
    if (node.type === "block") {
      const index = node["index"]
      const block = typeof index === "number" ? document.blocks[index] : undefined
      let inside = around
      if (block !== undefined) {
        if (!holdsSections(block)) return
        const chapter = pageOf(block) !== undefined
        inside =
          chapter && atRoot
            ? { ...around, page: block.index }
            : {
                ...around,
                within: [...around.within, block.index],
                inPart: around.inPart || !chapter,
              }
      }
      for (const child of node.children ?? []) visit(child, inside, false)
      return
    }
    const level = levelOf(node)
    if (level === undefined) {
      for (const child of node.children ?? []) visit(child, around, false)
      return
    }
    const text = textOf(node).trim()
    if (text === "") return
    const { page, within, inPart } = around
    const id = inPart ? `runbook-section-part-${parts++}` : sectionId(plain++)
    list.push({
      id,
      level,
      text,
      ...(page === undefined ? {} : { page }),
      ...(within.length === 0 ? {} : { within }),
    })
    ids.set(node, id)
  }
  const outside: Around = { within: [], inPart: false }
  for (const child of document.tree.children ?? []) visit(child, outside, true)
  return { list, ids }
}

/** The headings whose part shows. A closed `<details>` and the folded introduction count as shown. */
export function shownSections(
  sections: ReadonlyArray<Section>,
  shown: ReadonlyMap<number, ShownView> | undefined,
  instructionMode: boolean,
): ReadonlyArray<Section> {
  if (instructionMode) return sections
  return sections.filter(({ within }) => !within?.some((index) => shown?.get(index)?.hidden))
}
