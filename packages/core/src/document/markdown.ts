import { Option, Result, Schema } from "effect"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { bugInRunbooksError } from "../errors/bug.ts"
import type { Position } from "./configError.ts"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS, tooMuchMarkdown } from "./markdownWork.ts"
import { MarkdownPart, type MarkdownRefusal, type TreeNode } from "./tree.ts"
import { MAX_NESTING, type MdxNode, refuseTooDeep, TooDeep } from "./mdx.ts"

const processor = unified().use(remarkParse).use(remarkGfm).use(refuseTooDeep).freeze()

const decodePart = Schema.decodeUnknownOption(MarkdownPart)

interface Parsed {
  readonly type: string
  readonly value?: unknown
  readonly children?: ReadonlyArray<Parsed>
}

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

/** Five times the longest description in the repository's runbooks. */
export const MAX_BLOCK_MARKDOWN_CHARS = 1_000

export const drawsAsMarkdown = (text: string): boolean => text.length <= MAX_BLOCK_MARKDOWN_CHARS

export const textTree = (source: string): TreeNode => ({
  type: "root",
  children: [{ type: "text", value: source }],
})

export function blockMarkdownTree(source: string): TreeNode | undefined {
  return drawsAsMarkdown(source) ? markdownTree(source) : undefined
}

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

export const tooSlowToPreview = (millis: number): PreviewRefused => ({
  reason: "tooSlow",
  message: `Reading the text took over ${most(millis / 1000)} seconds, longer than a preview waits, so it isn't previewed.`,
})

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

export function allowedParts(node: Parsed): ReadonlyArray<TreeNode> {
  const children = node.children?.flatMap(allowedParts)
  const part = decodePart(node)
  if (Option.isNone(part))
    return children ?? (typeof node.value === "string" ? [{ type: "text", value: node.value }] : [])
  return [{ ...part.value, ...(children === undefined ? {} : { children }) }]
}
