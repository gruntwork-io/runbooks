/**
 * Author markdown that is not a runbook, such as a field's description, as
 * the tree the window walks. The core parses it, so the window's bundle has
 * no parser and only walks trees: one parser and one allowlist for all of an
 * author's markdown. It is parsed as the runbook's markdown is, with
 * remark-parse and remark-gfm, but as plain markdown, not MDX: a tag is
 * `html`, which the walk shows as text, and `{...}` is text.
 */
import { Option, Schema } from "effect"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { MarkdownPart, type TreeNode } from "./tree.ts"
import { type MdxNode, refuseTooDeep, TooDeep } from "./mdx.ts"

/**
 * Frozen here, so its plugins attach as the module loads: left to the first
 * parse, a parse that runs out of stack while they attach leaves the
 * processor without a parser for every later call.
 */
const processor = unified().use(remarkParse).use(remarkGfm).use(refuseTooDeep).freeze()

const decodePart = Schema.decodeUnknownOption(MarkdownPart)

/** A parsed node, as `allowedParts` reads it. */
interface Parsed {
  readonly type: string
  readonly value?: unknown
  readonly children?: ReadonlyArray<Parsed>
}

/**
 * `source` as the window's walk draws it, or undefined when it nests more
 * than `MAX_NESTING` levels deep, as a runbook may not: the same bound, for
 * the engine's encoding and the window's walk.
 */
export function markdownTree(source: string): TreeNode | undefined {
  let tree: MdxNode
  try {
    tree = processor.parse(source) as MdxNode
  } catch (error) {
    if (error instanceof TooDeep) return undefined
    throw error
  }
  return { type: "root", children: (tree.children ?? []).flatMap(allowedParts) }
}

/**
 * The most characters, as an author wrote them, of a block's markdown (its
 * description, or a prop of its own that is markdown) that the window draws
 * as markdown. A longer text is sent with no tree, and the window draws the
 * text. Five times the longest description in the repository's runbooks
 * (202), and so short that the parser's worst case, nested emphasis, takes
 * about 6 ms: it takes 22 ms at 2,000 characters and 330 ms at 8,000, and
 * a tree is up to 23 times the size of its text.
 */
export const MAX_BLOCK_MARKDOWN_CHARS = 1_000

/** Whether `text`, as an author wrote it, is short enough for the window to draw as markdown. */
export const drawsAsMarkdown = (text: string): boolean => text.length <= MAX_BLOCK_MARKDOWN_CHARS

/**
 * `source` as the window walks a text that is not parsed: the text alone,
 * in a root.
 */
export const textTree = (source: string): TreeNode => ({
  type: "root",
  children: [{ type: "text", value: source }],
})

/**
 * `source`, a block's markdown as `markdownTree` has it, or undefined where
 * it is too long to draw as markdown (`drawsAsMarkdown`) as well as where
 * it nests too deep.
 */
export function blockMarkdownTree(source: string): TreeNode | undefined {
  return drawsAsMarkdown(source) ? markdownTree(source) : undefined
}

/**
 * `node` as the walk's allowlist (`MarkdownPart`) takes it, with only what
 * the walk reads of it and its children. A part the allowlist does not take
 * is put where it was as the walk draws it: its children, or its text.
 * Plain markdown makes no such part today; one a parser upgrade adds is
 * shown as the walk would show it.
 */
export function allowedParts(node: Parsed): ReadonlyArray<TreeNode> {
  const children = node.children?.flatMap(allowedParts)
  const part = decodePart(node)
  if (Option.isNone(part))
    return children ?? (typeof node.value === "string" ? [{ type: "text", value: node.value }] : [])
  return [{ ...part.value, ...(children === undefined ? {} : { children }) }]
}
