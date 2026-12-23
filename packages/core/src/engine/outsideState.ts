import { Function } from "effect"
import { ifClass } from "@runbooks/blocks-core/contract"
import type { BlockNode, EdgeSource, RunbookDocument } from "../document/document.ts"

const standsForOutsideState = (node: BlockNode): boolean => {
  switch (node.class) {
    case "credential":
      return true
    case "task":
      return node.block.outsideState === true
    case "display":
    case "form":
      return false
    default:
      return Function.absurd(node)
  }
}

const isScriptTask = (node: BlockNode): boolean =>
  node._tag === "Configured" && ifClass(node, "task")?.block.scripts !== undefined

function givesWhatIsRead(source: EdgeSource): boolean {
  switch (source._tag) {
    case "Output":
      return true
    case "Prop":
      switch (source.capability) {
        case "env":
        case "git-credential":
        case "repository":
          return true
        case "run":
        case "values":
          return false
        default:
          return Function.absurd(source.capability)
      }
  }
}

export function readersOfOutsideState(document: RunbookDocument): ReadonlySet<number> {
  const reads = new Map<number, Array<number>>()
  for (const { from, to, source } of document.edges)
    if (givesWhatIsRead(source)) reads.set(from, [...(reads.get(from) ?? []), to])
  const known = new Map<number, boolean>()
  const readsOutside = (index: number, visiting: ReadonlySet<number>): boolean => {
    const node = document.blocks[index]
    if (node === undefined || !isScriptTask(node) || visiting.has(index)) return false
    const was = known.get(index)
    if (was !== undefined) return was
    const along = new Set(visiting).add(index)
    const result = (reads.get(index) ?? []).some((to) => {
      const target = document.blocks[to]
      return target !== undefined && (standsForOutsideState(target) || readsOutside(to, along))
    })
    known.set(index, result)
    return result
  }
  return new Set(
    document.blocks.flatMap(({ index }) => (readsOutside(index, new Set()) ? [index] : [])),
  )
}
