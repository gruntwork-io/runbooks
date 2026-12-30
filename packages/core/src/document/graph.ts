import {
  type BlockId,
  type Capability,
  ifClass,
  type OutputNames,
} from "@runbooks/blocks-core/contract"
import {
  type AnyBlock,
  blocksOf,
  outputDeclsOf,
  providesOf,
  type Registry,
} from "@runbooks/blocks-core/registry"
import type { BlockErrorCode, Span } from "./configError.ts"
import type { Edge, EdgeSource, NodeName, NodePlace } from "./document.ts"
import { said, saidInCode, saidPath } from "../domain/boilerplate/said.ts"
import { nearest } from "./nearest.ts"

export interface GraphBlock extends Pick<NodePlace, "index" | "tag">, Partial<NodeName> {
  readonly block: AnyBlock
  readonly props: unknown
}

export interface WrittenReference {
  readonly from: number
  readonly prop?: string
  readonly target: BlockId
  readonly targetAsWritten: string
  readonly source: EdgeSource
  readonly span: Span
  readonly shown?: true
  readonly filledIn?: true
  readonly condition?: true
  readonly loopsOnly?: true
  readonly scope?: string
  readonly needsOneOf?: ReadonlyArray<OutputNames> | undefined
  readonly inFile?: {
    readonly path: string
    readonly location: string
  }
}

export type Report = (
  code: BlockErrorCode,
  message: () => string,
  span: Span,
  more: {
    readonly block: { readonly tag: string; readonly id?: string }
    readonly prop?: string
    readonly suggestion?: () => string | undefined
    readonly index: number
    readonly file?: string
  },
) => void

const DOES: Record<Capability, string> = {
  values: "give values",
  run: "run",
  env: "give environment variables",
  "git-credential": "give a git credential",
  repository: "give a repository",
}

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
  const madeBy: WrittenReference[] = []
  const seen = new Map<string, number>()
  const unread = new Map<number, Unread>()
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
    if (!fits(reference, from, target, registry, report, unread)) continue
    if (reference.shown) continue
    const key = `${reference.from} ${target.index} ${JSON.stringify(reference.source)}`
    const known = seen.get(key)
    if (known !== undefined) {
      if (reference.loopsOnly) continue
      const { filledIn: _, ...rest } = edges[known]!
      if (!reference.filledIn) edges[known] = rest
      continue
    }
    seen.set(key, edges.length)
    edges.push({
      from: reference.from,
      to: target.index,
      source: reference.source,
      file: reference.inFile?.location ?? file,
      span: reference.span,
      ...(reference.filledIn ? { filledIn: true } : {}),
    })
    madeBy.push(reference)
  }
  reportUndeclared(unread, report)
  reportCycles(blocks, edges, madeBy, report)
  return edges.filter((_, position) => madeBy[position]?.loopsOnly !== true)
}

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

export function blockName(node: { readonly tag: string; readonly idAsWritten?: string }): string {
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

interface Unread {
  readonly target: GraphBlock
  readonly declared: ReadonlyArray<string>
  readonly keys: string[]
  readonly readers: Array<{ readonly reference: WrittenReference; readonly from: GraphBlock }>
}

function fits(
  reference: WrittenReference,
  from: GraphBlock,
  target: GraphBlock,
  registry: Registry,
  report: Report,
  unread: Map<number, Unread>,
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
    if (provides(block, capability)) return declaresALogin(reference, from, target, report)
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
  if (target.props === undefined) return true
  const outputs = outputDeclsOf(block, target.props)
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
  const entry = unread.get(target.index) ?? { target, declared, keys: [], readers: [] }
  if (!entry.keys.includes(source.key)) entry.keys.push(source.key)
  entry.readers.push({ reference, from })
  unread.set(target.index, entry)
  return false
}

function declaresALogin(
  reference: WrittenReference,
  from: GraphBlock,
  target: GraphBlock,
  report: Report,
): boolean {
  const { needsOneOf } = reference
  if (needsOneOf === undefined || target.props === undefined) return true
  const declared = Object.keys(outputDeclsOf(target.block, target.props))
  const sets = needsOneOf.map((names) => {
    const missing = names.filter((name) => !declared.includes(name))
    return { names, missing, held: names.length - missing.length }
  })
  const [first] = sets
  if (first === undefined || sets.some(({ missing }) => missing.length === 0)) return true
  const [closest] = sets
    .filter(({ held }) => held > 0)
    .sort((a, b) => a.missing.length - b.missing.length || b.held - a.held)
  report(
    "undeclaredOutput",
    () =>
      undeclaredMessage(
        target,
        declared,
        (closest ?? first).missing,
        `${blockName(from)} needs to sign in`,
        closest === undefined ? () => otherLogins(from, needsOneOf.slice(1)) : undefined,
      ),
    reference.span,
    at(reference, from),
  )
  return false
}

function otherLogins(from: GraphBlock, others: ReadonlyArray<OutputNames>): string {
  if (others.length === 0) return ""
  if (others.length > 2)
    return ` The docs page of <${from.tag}> lists the other outputs it can sign in with.`
  return ` ${blockName(from)} can also sign in with ${others.map(listed).join(", or with ")}.`
}

function reportUndeclared(unread: ReadonlyMap<number, Unread>, report: Report): void {
  for (const { target, declared, keys, readers } of unread.values()) {
    const message = undeclaredMessage(target, declared, keys, "other blocks read")
    const [only, ...more] = keys
    for (const { reference, from } of readers) {
      report("undeclaredOutput", () => message, reference.span, {
        ...at(reference, from),
        suggestion: () =>
          only !== undefined && more.length === 0 ? nearest(only, declared) : undefined,
      })
    }
  }
}

const MAX_LISTED_OUTPUTS = 10
const LISTED_CHARS = 450
const OUTPUT_NAME = /^[A-Za-z_]\w{0,59}$/

function undeclaredMessage(
  target: GraphBlock,
  declared: ReadonlyArray<string>,
  keys: ReadonlyArray<string>,
  neededBy: string,
  afterDeclaring?: () => string,
): string {
  const how = declareIt(target, declared, keys)
  return `${blockName(target)} doesn't declare ${listed(keys)}, which ${neededBy}. ${
    declared.length > 0 ? `It declares: ${listed(declared)}.` : "It declares no outputs."
  }${how}${how === "" ? "" : (afterDeclaring?.() ?? "")}`
}

function listed(keys: ReadonlyArray<string>): string {
  const shown: string[] = []
  let chars = 0
  for (const key of keys) {
    const item = `\`${saidInCode(key)}\``
    if (shown.length > 0 && chars + item.length > LISTED_CHARS) break
    shown.push(item)
    chars += item.length + 2
  }
  const rest = keys.length - shown.length
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ")
}

function declareIt(
  target: GraphBlock,
  declared: ReadonlyArray<string>,
  keys: ReadonlyArray<string>,
): string {
  const prop = target.block.outputsProp?.(target.props)
  if (prop === undefined) return ""
  const all = [...declared, ...keys]
  const them = keys.length === 1 ? "it" : "them"
  if (all.length > MAX_LISTED_OUTPUTS || !all.every((each) => OUTPUT_NAME.test(each)))
    return ` To declare ${them}, add the names to \`${prop}\` on ${blockName(target)}.`
  const list = `${prop}={[${all.map((each) => `"${each}"`).join(", ")}]}`
  return declared.length > 0
    ? ` To declare ${them}, write \`${list}\` on ${blockName(target)}.`
    : ` To declare ${them}, add \`${list}\` to ${blockName(target)}.`
}

function tagsWhere(registry: Registry, test: (block: AnyBlock) => boolean): ReadonlyArray<string> {
  return Object.keys(registry)
    .filter((tag) => blocksOf(registry, tag).some(test))
    .sort()
    .map((tag) => `<${tag}>`)
}

function fills(block: AnyBlock, scope: string): boolean {
  return ifClass(block, "credential")?.scope === scope
}

export function referenceCapabilities(
  block: AnyBlock,
): ReadonlyArray<readonly [prop: string, capability: Capability]> {
  return Object.entries(block.references).flatMap(([prop, reference]) =>
    typeof reference === "string" ? [[prop, reference] as const] : [],
  )
}

export function provides(block: AnyBlock, capability: Capability): boolean {
  return providesOf(block).includes(capability)
}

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
  let refused = true
  while (refused) {
    refused = false
    for (const component of stronglyConnected(blocks.length, edges, out)) {
      const start = Math.min(...component)
      const loop = shortestLoop(start, new Set(component), edges, out)
      const [first] = loop
      if (first === undefined) continue
      out.delete(start)
      refused = true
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
}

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
