/**
 * Author markdown that is not a runbook, such as a field's description, as
 * the tree the window walks. The core parses it, so the window's bundle has
 * no parser and only walks trees: one parser and one allowlist for all of an
 * author's markdown. It is parsed as the runbook's markdown is, with
 * remark-parse and remark-gfm, but as plain markdown, not MDX: a tag is
 * `html`, which the walk shows as text, and `{...}` is text.
 */
import { Option, Result, Schema } from "effect"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { bugInRunbooksError } from "../errors/bug.ts"
import type { Position } from "./configError.ts"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS, tooMuchMarkdown } from "./markdownWork.ts"
import { MarkdownPart, type MarkdownRefusal, type TreeNode } from "./tree.ts"
import { MAX_NESTING, type MdxNode, refuseTooDeep, TooDeep } from "./mdx.ts"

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
 * about 6 ms: it takes 22 ms at 2,000 characters and 330 ms at 8,000. A
 * tree is many times the size of its text: of the shapes measured, 1,000
 * characters of lists nested 49 deep came to the most, 66,631.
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
 * Why a text is not previewed: `reason` for a client to branch on, and
 * `message` for the person, which says where the text goes past what a
 * preview takes where it can.
 */
export interface PreviewRefused {
  readonly reason: MarkdownRefusal
  readonly message: string
}

const most = (limit: number) => limit.toLocaleString("en-US")

const placeOf = ({ line, column }: Position) => `line ${line}, column ${column}`

const tooDeep = (at: Position | undefined): PreviewRefused => ({
  reason: "tooDeep",
  message: `The text nests quotes, lists and other parts more than ${MAX_NESTING} levels deep${at === undefined ? "" : `, first at ${placeOf(at)}`}, so it isn't previewed.`,
})

/**
 * Why a text is not previewed when reading it took longer than `millis`,
 * as a preview read in a worker thread is stopped (`PreviewParser`).
 */
export const tooSlowToPreview = (millis: number): PreviewRefused => ({
  reason: "tooSlow",
  message: `Reading the text took over ${most(millis / 1000)} seconds, longer than a preview waits, so it isn't previewed.`,
})

/**
 * A text a person is writing, such as a pull request's description, as the
 * window walks it for a preview. It is read as a runbook's markdown is, so
 * it is refused where a runbook's would be: past `MAX_LIST_ITEMS` list
 * items or `MAX_INLINE_MARKS` of the characters that make links, emphasis
 * and tables, which take too long to read, or nested past `MAX_NESTING`
 * levels. Unlike a runbook's, its fenced code counts: plain markdown reads
 * four spaces before three backticks as indented code, and ends a fence in
 * a list item with the item, so a line that looks fenced can be markdown to
 * the parser (`FencedCode`). It is plain markdown, not MDX (`markdownTree`),
 * so a tag comes back as an `html` part, which the walk draws as text.
 *
 * Its tree is at most `mostTreeChars` characters as JSON, which bounds what
 * the window is sent and walks. The limits above do not bound it: a tree is
 * many times the size of its text. The shapes measured came to 24 times for
 * lines of `>a`, 31 times for list items, and 66 times for lists nested 49
 * deep, and 65,536 characters of `>a` lines make 1.59 million.
 */
export function previewTree(
  text: string,
  mostTreeChars: number,
): Result.Result<TreeNode, PreviewRefused> {
  const crowded = tooMuchMarkdown(text, MAX_NESTING, "counted")
  if (crowded !== undefined) {
    switch (crowded.of) {
      case "nesting":
        return Result.fail(tooDeep(crowded.at))
      case "listItems":
        return Result.fail({
          reason: "tooMuch",
          message: `The text holds more than ${most(MAX_LIST_ITEMS)} list items, the most a preview reads: the first past them is at ${placeOf(crowded.at)}, so it isn't previewed.`,
        })
      case "marks":
        return Result.fail({
          reason: "tooMuch",
          message: `The text holds more than ${most(MAX_INLINE_MARKS)} of the characters [, *, ~, | and _ (not an _ inside a word), the most a preview reads: the first past them is at ${placeOf(crowded.at)}, so it isn't previewed.`,
        })
      default: {
        const unhandled: never = crowded
        throw bugInRunbooksError(`no preview refusal for ${JSON.stringify(unhandled)}`)
      }
    }
  }
  const tree = markdownTree(text)
  if (tree === undefined) return Result.fail(tooDeep(undefined))
  if (JSON.stringify(tree).length > mostTreeChars)
    return Result.fail({
      reason: "tooLarge",
      message: `What the text comes to is over ${most(mostTreeChars)} characters, more than a preview draws, so it isn't previewed.`,
    })
  return Result.succeed(tree)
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
