/**
 * Which script tasks read state outside the session, so that a resumed
 * session's outputs of theirs describe it as it was (`BlockView.fromEarlierRun`).
 */
import { Function } from "effect"
import type { BlockNode, EdgeSource, RunbookDocument } from "../document/document.ts"

/** Whether `node`'s block declares that what it gives stands outside the session (`outsideState`). */
const declaresOutsideState = (node: BlockNode): boolean => {
  switch (node.class) {
    case "task":
    case "credential":
      return node.block.outsideState === true
    case "display":
    case "form":
      return false
    default:
      return Function.absurd(node)
  }
}

/** Whether `node` is a script task: it runs a script its author wrote, whose outputs say what the script read. */
const isScriptTask = (node: BlockNode): boolean =>
  node._tag === "Configured" && node.class === "task" && node.block.scripts !== undefined

/**
 * Whether a reference gives the reading block something its script sees: an
 * output, the environment of a block, a git credential or a repository.
 * `run` only orders blocks, and `values` reads a form, which no block
 * declares as outside the session.
 */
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

/**
 * The index of each script task that reads, with `repository`, `envFrom`, a
 * `git-credential` prop or an `{{ .outputs }}` template, a block that
 * declares `outsideState` or a script task that does, however far back.
 * A reference that only orders blocks (`dependsOn`) reads nothing.
 */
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
      return target !== undefined && (declaresOutsideState(target) || readsOutside(to, along))
    })
    known.set(index, result)
    return result
  }
  return new Set(
    document.blocks.flatMap(({ index }) => (readsOutside(index, new Set()) ? [index] : [])),
  )
}
