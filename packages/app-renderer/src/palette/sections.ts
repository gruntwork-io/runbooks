import { type DocumentView, markedOneLine, type ShownView } from "@runbooks/core/protocol"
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

/** Where something stands in the runbook. */
export interface Spot {
  readonly page?: number
  /** The blocks around it, from the outside in. */
  readonly around: ReadonlyArray<number>
  /** Those of them that are steps. */
  readonly steps: ReadonlyArray<number>
}

export type Heading = Section & Spot

export interface Sections {
  readonly list: ReadonlyArray<Section>
  /** Every heading with a text, those inside steps too. */
  readonly all: ReadonlyArray<Heading>
  readonly ids: ReadonlyMap<TreeNode, string>
  readonly blocks: ReadonlyMap<number, Spot>
  /** The footnotes the runbook's text defines, by element id. */
  readonly footnotes: ReadonlyMap<string, Spot>
}

export const footnoteId = (identifier: string): string =>
  `user-content-fn-${markedOneLine(identifier)}`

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

interface Around extends Spot {
  /** The display blocks around, but for the chapter. */
  readonly within: ReadonlyArray<number>
  /** Whether a block that isn't a chapter is around, which gives an id of the other form. */
  readonly inPart: boolean
  /** Whether a block whose headings aren't the runbook's own is around. */
  readonly inStep: boolean
}

const spotOf = ({ page, around, steps }: Around): Spot => ({
  ...(page === undefined ? {} : { page }),
  around,
  steps,
})

export function sectionsOf(document: Pick<DocumentView, "tree" | "blocks">): Sections {
  const list: Section[] = []
  const all: Heading[] = []
  const ids = new Map<TreeNode, string>()
  const blocks = new Map<number, Spot>()
  const footnotes = new Map<string, Spot>()
  // Counted apart, so a heading in a part or a step doesn't renumber the others.
  let plain = 0
  let parts = 0
  let stepped = 0
  const visit = (node: TreeNode, around: Around, atRoot: boolean) => {
    if (node.type === "block") {
      const index = node["index"]
      const block = typeof index === "number" ? document.blocks[index] : undefined
      let inside = around
      if (block !== undefined) {
        blocks.set(block.index, spotOf(around))
        const chapter = pageOf(block) !== undefined
        inside = {
          ...around,
          around: [...around.around, block.index],
          inStep: around.inStep || !holdsSections(block),
          steps: block.step ? [...around.steps, block.index] : around.steps,
          ...(chapter && atRoot
            ? { page: block.index }
            : {
                within: [...around.within, block.index],
                inPart: around.inPart || !chapter,
              }),
        }
      }
      for (const child of node.children ?? []) visit(child, inside, false)
      return
    }
    const identifier = node["identifier"]
    if (node.type === "footnoteDefinition" && typeof identifier === "string") {
      const id = footnoteId(identifier)
      if (!footnotes.has(id)) footnotes.set(id, spotOf(around))
    }
    const level = levelOf(node)
    if (level === undefined) {
      for (const child of node.children ?? []) visit(child, around, false)
      return
    }
    const text = textOf(node).trim()
    if (text === "") return
    const { page, within, inPart, inStep } = around
    const id = inStep
      ? `runbook-section-step-${stepped++}`
      : inPart
        ? `runbook-section-part-${parts++}`
        : sectionId(plain++)
    const section: Section = {
      id,
      level,
      text,
      ...(page === undefined ? {} : { page }),
      ...(within.length === 0 ? {} : { within }),
    }
    if (!inStep) list.push(section)
    all.push({ ...section, ...spotOf(around) })
    ids.set(node, id)
  }
  const outside: Around = { around: [], steps: [], within: [], inPart: false, inStep: false }
  for (const child of document.tree.children ?? []) visit(child, outside, true)
  return { list, all, ids, blocks, footnotes }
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
