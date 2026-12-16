import { createHash } from "node:crypto"
import { Option, Schema } from "effect"
import { TickKey, type TreeNode } from "./tree.ts"

export interface TickScope {
  readonly block?: string
  readonly prop?: string
}

const BREAKS: ReadonlySet<string> = new Set(["paragraph", "break", "code", "blockquote"])

const SKIPPED: ReadonlySet<string> = new Set(["list", "block", "html"])

function plainText(node: TreeNode): string {
  if (SKIPPED.has(node.type)) return ""
  const own = typeof node["value"] === "string" ? node["value"] : ""
  const inner = own + (node.children ?? []).map(plainText).join("")
  return BREAKS.has(node.type) ? ` ${inner} ` : inner
}

const words = (node: TreeNode): string => plainText(node).replace(/\s+/g, " ").trim()

const toKey = Schema.decodeSync(TickKey)

const hashed = (text: string): TickKey =>
  toKey(createHash("sha256").update(text).digest("hex").slice(0, 16))

export function tickedTree(
  tree: TreeNode,
  scope: TickScope,
  blockOf: (index: number) => string | undefined = () => undefined,
): TreeNode {
  let heading = ""
  const seen = new Map<string, number>()

  const visit = (
    node: TreeNode,
    block: string | undefined,
    above: ReadonlyArray<string>,
  ): TreeNode => {
    if (node.type === "heading") heading = words(node)
    let inside = block
    let nested = above
    let tick: TickKey | undefined
    if (node.type === "block" && typeof node["index"] === "number")
      inside = blockOf(node["index"]) ?? block
    if (node.type === "listItem") {
      const own = words(node)
      if (typeof node["checked"] === "boolean") {
        const place = JSON.stringify([heading, inside ?? null, scope.prop ?? null, above, own])
        const earlier = seen.get(place) ?? 0
        seen.set(place, earlier + 1)
        tick = hashed(JSON.stringify([place, earlier]))
      }
      nested = [...above, own]
    }
    const { children, ...fields } = node
    return {
      ...fields,
      ...(tick === undefined ? {} : { tick }),
      ...(children === undefined
        ? {}
        : { children: children.map((child) => visit(child, inside, nested)) }),
    }
  }

  return visit(tree, scope.block, [])
}

export function tickedItemsIn(tree: TreeNode): ReadonlyMap<TickKey, boolean> {
  const items = new Map<TickKey, boolean>()
  const visit = (node: TreeNode) => {
    if (node.type === "listItem" && typeof node["checked"] === "boolean") {
      const key = Schema.decodeUnknownOption(TickKey)(node["tick"])
      if (Option.isSome(key)) items.set(key.value, node["checked"])
    }
    node.children?.forEach(visit)
  }
  visit(tree)
  return items
}
