/**
 * The reference graph: each reference a block makes, checked against the
 * block it names, as edges between block indices. A reference is a
 * configuration error when it names no block, names a block without the
 * capability its prop needs, reads an output key the block does not
 * declare, or closes a cycle.
 */
import type { BlockId, Capability } from "@runbooks/blocks-core/contract"
import { type AnyBlock, blocksOf, providesOf, type Registry } from "@runbooks/blocks-core/registry"
import type { BlockErrorCode, Span } from "./configError.ts"
import type { Edge, EdgeSource, NodeFields } from "./document.ts"
import { said, saidInCode, saidPath } from "../domain/boilerplate/said.ts"
import { nearest } from "./nearest.ts"

/**
 * A block as the graph checks references against it, before they decide
 * whether it is configured: its registry block, and its props, undefined
 * when they don't decode.
 */
export interface GraphBlock extends Pick<NodeFields, "index" | "tag" | "id" | "idAsWritten"> {
  readonly block: AnyBlock
  readonly props: unknown
}

/** One reference as the author wrote it, before the block it names is looked up. */
export interface WrittenReference {
  /** The index of the block that reads. */
  readonly from: number
  /**
   * The prop the reference is written in, or that names the file it is in.
   * Absent for a file no prop holds as written.
   */
  readonly prop?: string
  readonly target: BlockId
  /** The target's id as written, for messages. */
  readonly targetAsWritten: string
  readonly source: EdgeSource
  /** In the runbook, or in `inFile` when there is one. */
  readonly span: Span
  /**
   * In text the block only shows: checked as any reference is, but making
   * no edge, so nothing waits for it.
   */
  readonly shown?: true
  /**
   * A show condition's (`BlockNode.showWhen`), so also `shown`. It may not
   * name its own block, nor read an output its block declares sensitive:
   * nothing secret decides what shows.
   */
  readonly condition?: true
  /**
   * An `*AuthId`'s: the scope of the credential block it may name
   * (`CredentialBlock.scope`). Another block, even one that gives
   * environment variables, is a configuration error.
   */
  readonly scope?: string
  /** A file a block names, when the reference is written in it. */
  readonly inFile?: {
    /** Relative to the runbook's folder, for messages. */
    readonly path: string
    /** As error locations name it. */
    readonly location: string
  }
}

/**
 * Reports one configuration error at a reference, in the block at `index`,
 * the reading block. The message is built only if the document lists the
 * error (`FoundErrors`): a file holds hundreds of thousands of reads.
 */
export type Report = (
  code: BlockErrorCode,
  message: () => string,
  span: Span,
  more: {
    readonly block: { readonly tag: string; readonly id?: string }
    readonly prop?: string
    /** The nearest name, searched for only if the document lists the error (`FoundErrors`). */
    readonly suggestion?: () => string | undefined
    readonly index: number
    readonly file?: string
  },
) => void

/** What a block with the capability does, as it reads after "which doesn't". */
const DOES: Record<Capability, string> = {
  values: "give values",
  run: "run",
  env: "give environment variables",
  "git-credential": "give a git credential",
  repository: "give a repository",
}

/**
 * The edges `references` make between `blocks`, each reference that fails
 * reported and left out, and each `shown` one checked alone. Two
 * references with the same source between the same blocks make one edge,
 * at the first. Each reference is checked as it is taken from `references`
 * and held no longer, unless it makes an edge, so a caller that makes them
 * as they are asked for holds only those.
 */
export function referenceGraph(
  blocks: ReadonlyArray<GraphBlock>,
  references: Iterable<WrittenReference>,
  registry: Registry,
  file: string,
  report: Report,
): Edge[] {
  const byId = new Map<BlockId, GraphBlock>()
  for (const node of blocks) {
    if (node.id !== undefined && !byId.has(node.id)) byId.set(node.id, node)
  }
  const ids = blocks.flatMap((node) => (node.idAsWritten === undefined ? [] : [node.idAsWritten]))

  const edges: Edge[] = []
  /** The reference each edge came from, by the edge's position. */
  const madeBy: WrittenReference[] = []
  const seen = new Set<string>()
  for (const reference of references) {
    const from = blocks[reference.from]
    if (from === undefined) continue
    const target = byId.get(reference.target)
    if (target === undefined) {
      const missing = () =>
        reference.source._tag === "Prop"
          ? "no block has that id"
          : `no block has the id "${said(reference.targetAsWritten)}"`
      report(
        "missingReference",
        () => `${what(reference, from)}, and ${missing()}.`,
        reference.span,
        {
          ...at(reference, from),
          suggestion: () => nearest(reference.targetAsWritten, ids),
        },
      )
      continue
    }
    if (reference.condition && target.index === reference.from) {
      report(
        "badProp",
        () => `${what(reference, from)}: that is this block. A block can't show by its own result.`,
        reference.span,
        at(reference, from),
      )
      continue
    }
    if (!fits(reference, from, target, registry, report)) continue
    if (reference.shown) continue
    const key = `${reference.from} ${target.index} ${JSON.stringify(reference.source)}`
    if (seen.has(key)) continue
    seen.add(key)
    edges.push({
      from: reference.from,
      to: target.index,
      source: reference.source,
      file: reference.inFile?.location ?? file,
      span: reference.span,
    })
    madeBy.push(reference)
  }
  reportCycles(blocks, edges, madeBy, report)
  return edges
}

/** "`dependsOn` on <Command id="deploy"> names "setup"", or the template it reads. */
function what(reference: WrittenReference, from: GraphBlock): string {
  const { source, prop, targetAsWritten, inFile } = reference
  const where =
    inFile !== undefined
      ? `${saidPath(inFile.path)}, a file ${blockName(from)} names,`
      : prop === undefined
        ? blockName(from)
        : `\`${prop}\` on ${blockName(from)}`
  const target = said(targetAsWritten)
  if (source._tag === "Prop") return `${where} names "${target}"`
  return reference.condition
    ? `${where} reads ${target}.${said(source.key)}`
    : `${where} reads {{ .outputs.${target}.${said(source.key)} }}`
}

/** `<Run id="deploy">`, or `<Run>` for a block without an id: its id quoted (`said`). */
export function blockName(node: Pick<NodeFields, "tag" | "idAsWritten">): string {
  return node.idAsWritten === undefined
    ? `<${node.tag}>`
    : `<${node.tag} id="${said(node.idAsWritten)}">`
}

function at(reference: WrittenReference, from: GraphBlock) {
  return {
    block: { tag: from.tag, ...(from.idAsWritten !== undefined ? { id: from.idAsWritten } : {}) },
    ...(reference.prop !== undefined ? { prop: reference.prop } : {}),
    ...(reference.inFile !== undefined ? { file: reference.inFile.location } : {}),
    index: from.index,
  }
}

/** Whether `target` gives what `reference` needs: its capability, or the output key it reads. */
function fits(
  reference: WrittenReference,
  from: GraphBlock,
  target: GraphBlock,
  registry: Registry,
  report: Report,
): boolean {
  const { source } = reference
  const { block } = target
  if (source._tag === "Prop") {
    const { capability } = source
    const { scope } = reference
    if (provides(block, capability) && scope !== undefined && !fills(block, scope)) {
      const kinds = tagsWhere(registry, (each) => fills(each, scope))
      report(
        "missingCapability",
        () =>
          `\`${reference.prop}\` on ${blockName(from)} names ${blockName(target)}, and \`${reference.prop}\` names only a block that gives ${scope} credentials${
            kinds.length > 0 ? `: ${kinds.join(", ")}` : ", and no block does"
          }. To give the run the variables of ${blockName(target)}, name it in \`envFrom\` in place of \`${reference.prop}\`.`,
        reference.span,
        at(reference, from),
      )
      return false
    }
    if (provides(block, capability)) return true
    const providers = tagsWhere(registry, (each) => provides(each, capability))
    report(
      "missingCapability",
      () =>
        `\`${reference.prop}\` on ${blockName(from)} names ${blockName(target)}, which doesn't ${DOES[capability]}. ${
          providers.length > 0 ? `Blocks that do: ${providers.join(", ")}.` : "No block does."
        }`,
      reference.span,
      at(reference, from),
    )
    return false
  }
  // Its props did not decode, which is reported; there is nothing to check against.
  if (target.props === undefined) return true
  const outputs = block.class === "display" ? {} : block.outputs(target.props)
  const declared = Object.keys(outputs)
  if (declared.includes(source.key)) {
    const output = Object.entries(outputs).find(([key]) => key === source.key)?.[1]
    if (!reference.condition || output === undefined || !("sensitive" in output)) return true
    if (!output.sensitive) return true
    report(
      "badProp",
      () =>
        `${what(reference, from)}, which ${blockName(target)} declares sensitive. A show condition can't read a sensitive output, so nothing secret decides what shows.`,
      reference.span,
      at(reference, from),
    )
    return false
  }
  report(
    "undeclaredOutput",
    () =>
      `${what(reference, from)}, and ${blockName(target)} doesn't declare \`${saidInCode(source.key)}\`. ${
        declared.length > 0
          ? `It declares: ${declared.map((key) => `\`${saidInCode(key)}\``).join(", ")}.`
          : "It declares no outputs."
      }`,
    reference.span,
    { ...at(reference, from), suggestion: () => nearest(source.key, declared) },
  )
  return false
}

/** Each tag whose block, or one of whose blocks, passes `test`, as `<Tag>`, sorted. */
function tagsWhere(registry: Registry, test: (block: AnyBlock) => boolean): ReadonlyArray<string> {
  return Object.keys(registry)
    .filter((tag) => blocksOf(registry, tag).some(test))
    .sort()
    .map((tag) => `<${tag}>`)
}

/** Whether `block` is a credential block of `scope`. */
function fills(block: AnyBlock, scope: string): boolean {
  return block.class === "credential" && block.scope === scope
}

/** Whether `block` gives `capability` to blocks that name it (`providesOf`). */
export function provides(block: AnyBlock, capability: Capability): boolean {
  return providesOf(block).includes(capability)
}

/**
 * One error for each cycle: each set of blocks that wait for each other,
 * at the first of them in the file, naming the shortest loop through it.
 */
function reportCycles(
  blocks: ReadonlyArray<GraphBlock>,
  edges: ReadonlyArray<Edge>,
  madeBy: ReadonlyArray<WrittenReference>,
  report: Report,
): void {
  const out = new Map<number, number[]>()
  for (const [position, edge] of edges.entries()) {
    out.set(edge.from, [...(out.get(edge.from) ?? []), position])
  }
  for (const component of stronglyConnected(blocks.length, edges, out)) {
    const start = Math.min(...component)
    const loop = shortestLoop(start, new Set(component), edges, out)
    const [first] = loop
    if (first === undefined) continue
    const reference = madeBy[first]
    const from = blocks[start]
    if (reference === undefined || from === undefined) continue
    const message = () => {
      if (loop.length === 1)
        return `${what(reference, from)}: that is this block. A block can't wait for itself.`
      const chain = [...loop.map((position) => edges[position]?.from), start]
        .map((index) => {
          const written = index === undefined ? undefined : blocks[index]?.idAsWritten
          return written === undefined ? "" : said(written)
        })
        .join(" → ")
      return `These blocks wait for each other, so none of them can go first: ${chain}.`
    }
    report("cycle", message, reference.span, at(reference, from))
  }
}

/** Tarjan's algorithm: the sets of nodes that can each reach every other one in the set. */
function stronglyConnected(
  size: number,
  edges: ReadonlyArray<Edge>,
  out: ReadonlyMap<number, ReadonlyArray<number>>,
): number[][] {
  const order = new Map<number, number>()
  const low = new Map<number, number>()
  const stack: number[] = []
  const onStack = new Set<number>()
  const components: number[][] = []
  const visit = (node: number): void => {
    order.set(node, order.size)
    low.set(node, order.get(node) ?? 0)
    stack.push(node)
    onStack.add(node)
    for (const position of out.get(node) ?? []) {
      const next = edges[position]?.to
      if (next === undefined) continue
      if (!order.has(next)) {
        visit(next)
        low.set(node, Math.min(low.get(node) ?? 0, low.get(next) ?? 0))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node) ?? 0, order.get(next) ?? 0))
      }
    }
    if (low.get(node) !== order.get(node)) return
    const component: number[] = []
    let member: number | undefined
    do {
      member = stack.pop()
      if (member === undefined) break
      onStack.delete(member)
      component.push(member)
    } while (member !== node)
    components.push(component)
  }
  for (let node = 0; node < size; node++) {
    if (!order.has(node)) visit(node)
  }
  return components
}

/** The edges of the shortest path from `start` back to itself inside `members`, or none. */
function shortestLoop(
  start: number,
  members: ReadonlySet<number>,
  edges: ReadonlyArray<Edge>,
  out: ReadonlyMap<number, ReadonlyArray<number>>,
): number[] {
  const reachedBy = new Map<number, number>()
  const queue = [start]
  for (const node of queue) {
    for (const position of out.get(node) ?? []) {
      const next = edges[position]?.to
      if (next === start) {
        const path = [position]
        let back = node
        while (back !== start) {
          const via = reachedBy.get(back)
          if (via === undefined) break
          path.unshift(via)
          back = edges[via]?.from ?? start
        }
        return path
      }
      if (next !== undefined && members.has(next) && !reachedBy.has(next)) {
        reachedBy.set(next, position)
        queue.push(next)
      }
    }
  }
  return []
}
