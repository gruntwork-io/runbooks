/**
 * Runbook MDX as a syntax tree, and the literal values its props hold. The
 * tree is parsed with remark-parse, remark-mdx and remark-gfm, as today's
 * renderer compiles it, so authors write the same syntax. Nothing in it is
 * evaluated: a `{...}` is read as a literal value or refused.
 */
import type { Node as EstreeNode, Program } from "estree"
import remarkGfm from "remark-gfm"
import remarkMdx from "remark-mdx"
import remarkParse from "remark-parse"
import { type Processor, unified } from "unified"
import { bugInRunbooksError } from "../errors/bug.ts"
import type { Position, Span } from "./configError.ts"
import { type ExpressionReader, expressionReader } from "./expressionWork.ts"
import { markedInvisible } from "./invisible.ts"
import { type TooMuchMarkdown, tooMuchMarkdown } from "./markdownWork.ts"

/** The fields of the MDX mdast nodes the parser reads (mdast, mdast-util-mdx-jsx, mdast-util-mdx-expression). */
export interface MdxNode {
  readonly type: string
  /** A JSX element's or attribute's name; null for a fragment. */
  readonly name?: string | null
  /** Text, source, or an attribute's value: a string, null for a bare prop, or an expression. */
  readonly value?: string | null | MdxNode
  readonly attributes?: ReadonlyArray<MdxNode>
  readonly data?: { readonly estree?: Program | null }
  readonly children?: ReadonlyArray<MdxNode>
  readonly position?: { readonly start: Point; readonly end: Point }
  /** A code fence's language. */
  readonly lang?: string | null
  /** A markdown link's, image's or link definition's URL. */
  readonly url?: string
}

interface Point {
  readonly line: number
  readonly column: number
  readonly offset?: number
}

/** A prop's value as written: what a block's schema decodes. */
export type PropValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<PropValue>
  | { readonly [key: string]: PropValue }

/** What a runbook holds that would take too long to read, and where it passes the limit. */
export interface TooSlow {
  readonly of: "expressions" | TooMuchMarkdown["of"]
  readonly at: Position
}

/** Where MDX that does not parse goes wrong, and why. */
export interface SyntaxProblem {
  readonly reason: string
  readonly at: Position
}

/**
 * The tree of `source`; or its first part, in document order, more than
 * `MAX_NESTING` levels deep, or an expression's `[`, `{` and `(` nest that
 * deep; or where it holds more than reads in a reasonable time
 * (`MAX_EXPRESSION_WORK`, `MAX_LIST_ITEMS`, `MAX_INLINE_MARKS`); or why it
 * does not parse.
 */
export function parseMdx(
  source: string,
):
  | { readonly tree: MdxNode }
  | { readonly tooDeep: Span }
  | { readonly tooSlow: TooSlow }
  | { readonly problem: SyntaxProblem } {
  const crowded = tooMuchMarkdown(source, MAX_NESTING, "skipped")
  if (crowded !== undefined)
    return crowded.of === "nesting"
      ? { tooDeep: { start: crowded.at, end: crowded.at } }
      : { tooSlow: crowded }
  const reading = expressionReader(MAX_NESTING)
  const processor = unified()
    .use(remarkParse)
    .use(remarkMdx, { acorn: reading.acorn })
    .use(remarkGfm)
    .use(refuseTooDeep)
    .freeze()
  try {
    const tree = processor.parse(source) as MdxNode
    return refusedFor(reading) ?? { tree }
  } catch (error) {
    if (error instanceof TooDeep) return { tooDeep: spanOf(error.node) }
    return refusedFor(reading) ?? { problem: syntaxProblem(error) }
  }
}

/** The refusal for the first expression `reading` left unread, if it left one. */
function refusedFor(
  reading: ExpressionReader,
): { readonly tooDeep: Span } | { readonly tooSlow: TooSlow } | undefined {
  const unread = reading.unreadAt()
  if (unread === undefined) return undefined
  switch (unread.why) {
    case "tooDeep":
      return { tooDeep: { start: unread.at, end: unread.at } }
    case "tooSlow":
      return { tooSlow: { of: "expressions", at: unread.at } }
    default: {
      const unhandled: never = unread.why
      throw bugInRunbooksError(`no refusal for an expression left unread as ${String(unhandled)}`)
    }
  }
}

/**
 * How many levels deep a runbook's tree may go below its root: each block,
 * element, quote, list, list item, paragraph and other part is a level
 * inside the one that holds it. The deepest of the repository's 87 MDX files
 * goes 17 deep. Electron's main process runs out of stack sending the window
 * a tree about 500 deep, and nested elements overflow the engine at 500, so
 * this leaves room for what the engine, the transport and the window's walk
 * add on top.
 */
export const MAX_NESTING = 100

/** Where `node` is in the source: from line 1, column 1, when the parser gave it no position. */
export function spanOf(node: MdxNode): Span {
  const { start, end } = node.position ?? {
    start: { line: 1, column: 1 },
    end: { line: 1, column: 1 },
  }
  return {
    start: { line: start.line, column: start.column },
    end: { line: end.line, column: end.column },
  }
}

/** Thrown out of a parse by `refuseTooDeep`, with the first part of the tree too deep. */
export class TooDeep extends Error {
  readonly node: MdxNode

  constructor(node: MdxNode) {
    super(`Nested more than ${MAX_NESTING} levels deep.`)
    this.node = node
  }
}

/**
 * A unified plugin: once the markdown parser has built the tree, it throws
 * `TooDeep` from the parse if any part is more than `MAX_NESTING` levels
 * deep. Its transform goes before every other plugin's, whatever order they
 * are used in: remark-gfm's walks the tree with a stack frame and a copy of
 * the path to it a level, so a tree tens of thousands deep takes gigabytes
 * and then runs it out of stack. That transform can then put a level more
 * around a URL the parser left as text, such as one written with a
 * character reference.
 */
export function refuseTooDeep(this: Processor): void {
  const extensions = (this.data().fromMarkdownExtensions ??= [])
  extensions.unshift({
    transforms: [
      (tree) => {
        const node = nestedTooDeep(tree as MdxNode)
        if (node !== undefined) throw new TooDeep(node)
      },
    ],
  })
}

/**
 * The first part of `tree`, in document order, more than `MAX_NESTING`
 * levels below it, or undefined when none is. It keeps its own stack, so no
 * tree is too deep for it.
 */
function nestedTooDeep(tree: MdxNode): MdxNode | undefined {
  const pending: Array<readonly [MdxNode, number]> = [[tree, 0]]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [node, depth] = next
    if (depth > MAX_NESTING) return node
    // Last child first, so the first is taken next.
    for (const child of [...(node.children ?? [])].reverse()) pending.push([child, depth + 1])
  }
  return undefined
}

function syntaxProblem(error: unknown): SyntaxProblem {
  // A VFileMessage has its reason and place apart. Under Bun every Error has
  // a `line`, the JavaScript's, so `reason` is what marks one.
  if (error instanceof Error && "reason" in error && typeof error.reason === "string") {
    // A tag left open has no place, only its span at the end of the reason: "(3:1-3:30)".
    const [, inReason = "1", columnInReason = "1"] =
      /\((\d+):(\d+)(?:-\d+:\d+)?\)$/.exec(error.reason) ?? []
    const line = "line" in error && typeof error.line === "number" ? error.line : Number(inReason)
    const column =
      "column" in error && typeof error.column === "number" ? error.column : Number(columnInReason)
    // For JavaScript it cannot parse, MDX says only "Could not parse
    // expression with acorn" and keeps acorn's reason as the cause.
    const reason =
      "ruleId" in error && error.ruleId === "acorn" && error.cause instanceof Error
        ? error.cause.message
        : error.reason
    // It quotes the character it refuses, and the author's own words.
    return {
      reason: markedInvisible(reason),
      at: { line: Math.max(line, 1), column: Math.max(column, 1) },
    }
  }
  return { reason: markedInvisible(String(error)), at: { line: 1, column: 1 } }
}

/**
 * A JSX attribute's value: true for a bare prop, the decoded text of a quoted
 * one, the value of a `{...}` literal. Undefined for a `{...}` that holds no
 * value a block takes: code, which the literal check refuses, or a regex.
 */
export function attributeValue(value: MdxNode["value"]): PropValue | undefined {
  if (value === null || value === undefined) return true
  if (typeof value === "string") return value
  const [statement, ...rest] = value.data?.estree?.body ?? []
  return statement?.type === "ExpressionStatement" && rest.length === 0
    ? literalValue(statement.expression)
    : undefined
}

/**
 * The value of a `{...}` text or flow expression: undefined for `{}` or a
 * comment, which render nothing, and for anything not a literal.
 */
export function expressionValue(node: MdxNode): PropValue | undefined {
  const [statement, ...rest] = node.data?.estree?.body ?? []
  return statement?.type === "ExpressionStatement" && rest.length === 0
    ? literalValue(statement.expression)
    : undefined
}

/**
 * A literal as the literal check allows it: a string, number, boolean or
 * null; a template string without `${...}`; a number with a leading `-` or
 * `+`; an array or object of those. A regex or bigint is allowed there but is
 * no value a block takes.
 */
function literalValue(node: EstreeNode | null): PropValue | undefined {
  if (node?.type === "Literal") {
    return "regex" in node || "bigint" in node ? undefined : node.value
  }
  if (node?.type === "TemplateLiteral") {
    return node.expressions.length === 0 ? (node.quasis[0]?.value.cooked ?? undefined) : undefined
  }
  if (node?.type === "UnaryExpression") {
    const { operator, argument } = node
    if ((operator !== "-" && operator !== "+") || argument.type !== "Literal") return undefined
    if (typeof argument.value !== "number") return undefined
    return operator === "-" ? -argument.value : argument.value
  }
  if (node?.type === "ArrayExpression") {
    const items = node.elements.map(literalValue)
    return items.every((item) => item !== undefined) ? items : undefined
  }
  if (node?.type === "ObjectExpression") {
    const entries: Array<[string, PropValue]> = []
    for (const property of node.properties) {
      if (property.type !== "Property" || property.kind !== "init") return undefined
      if (property.computed || property.method) return undefined
      const { key } = property
      const name =
        key.type === "Identifier"
          ? key.name
          : key.type === "Literal" && !("regex" in key) && !("bigint" in key)
            ? String(key.value)
            : undefined
      if (name === undefined || name === "__proto__") return undefined
      const value = literalValue(property.value)
      if (value === undefined) return undefined
      entries.push([name, value])
    }
    return Object.fromEntries(entries)
  }
  return undefined
}

/**
 * Front matter: a `---` line at the very start of the file, the YAML, if
 * any, and the next line that is just `---`.
 */
const FRONT_MATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/

/**
 * The front matter's YAML, and the source with the front matter blanked to
 * as many line breaks, so every position in the rest is the file's.
 */
export function splitFrontMatter(source: string): {
  readonly yaml: string | undefined
  readonly body: string
} {
  const match = FRONT_MATTER.exec(source)
  if (!match) return { yaml: undefined, body: source }
  const lineBreaks = match[0].split("\n").length - 1
  return { yaml: match[1] ?? "", body: "\n".repeat(lineBreaks) + source.slice(match[0].length) }
}
