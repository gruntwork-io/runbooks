import { Predicate } from "effect"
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

export interface MdxNode {
  readonly type: string
  readonly name?: string | null
  readonly value?: string | null | MdxNode
  readonly attributes?: ReadonlyArray<MdxNode>
  readonly data?: { readonly estree?: Program | null }
  readonly children?: ReadonlyArray<MdxNode>
  readonly position?: { readonly start: Point; readonly end: Point }
  readonly lang?: string | null
  readonly url?: string
}

interface Point {
  readonly line: number
  readonly column: number
  readonly offset?: number
}

export type PropValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<PropValue>
  | { readonly [key: string]: PropValue }

export interface TooSlow {
  readonly of: "expressions" | TooMuchMarkdown["of"]
  readonly at: Position
}

export interface SyntaxProblem {
  readonly reason: string
  readonly at: Position
}

type Parsed =
  | { readonly tree: MdxNode }
  | { readonly tooDeep: Span }
  | { readonly tooSlow: TooSlow }
  | { readonly problem: SyntaxProblem }

export function parseMdx(source: string): Parsed {
  const crowded = tooMuchMarkdown(source, MAX_NESTING, "skipped")
  if (crowded !== undefined)
    return crowded.of === "nesting"
      ? { tooDeep: { start: crowded.at, end: crowded.at } }
      : { tooSlow: crowded }
  const parsed = parseSource(source)
  if (!("problem" in parsed) || !parsed.problem.reason.startsWith(UNCLOSED_DETAILS)) return parsed
  let spans: ReadonlyArray<OffsetRange> | undefined
  let unread = false
  const split = splitDetailsOpenings(source, (offset) => {
    if (!unread) {
      spans ??= textSpans(source)
      unread = spans === undefined
    }
    return spans?.some(({ start, end }) => start < offset && offset < end) ?? false
  })
  if (unread || split.breaks.length === 0) return parsed
  return placedIn(parseSource(split.source), split.breaks)
}

function mdxPipeline(reading: ExpressionReader) {
  return unified().use(remarkParse).use(remarkMdx, { acorn: reading.acorn }).use(remarkGfm)
}

function parseSource(source: string): Parsed {
  const reading = expressionReader(MAX_NESTING)
  const processor = mdxPipeline(reading).use(refuseTooDeep).freeze()
  try {
    const tree = processor.parse(source) as MdxNode
    return refusedFor(reading) ?? { tree }
  } catch (error) {
    if (error instanceof TooDeep) return { tooDeep: spanOf(error.node) }
    return refusedFor(reading) ?? { problem: syntaxProblem(error) }
  }
}

interface OffsetRange {
  readonly start: number
  readonly end: number
}

interface LineBreak {
  readonly line: number
  readonly column: number
  readonly offset: number
}

const UNCLOSED_DETAILS = "Expected a closing tag for `<details"
const DETAILS_THEN_SUMMARY = /^( {0,3}<details(?:\s[^<>\n]*)?>)(?=[ \t]*<summary[\s>])/
const DETAILS_CLOSED = /<\/details\s*>/
const TEXT_TOKENS = [
  "codeText",
  "mdxTextExpression",
  "mdxFlowExpression",
  "mdxjsEsm",
  "mdxJsxFlowTagAttribute",
  "mdxJsxFlowTagExpressionAttribute",
  "mdxJsxTextTagAttribute",
  "mdxJsxTextTagExpressionAttribute",
] as const
const FENCE = /^ {0,3}(`{3,}|~{3,})/
const REASON_SPAN = /\((\d+):(\d+)-(\d+):(\d+)\)/

// MDX closes a `<details>` opened in a paragraph only at that paragraph's end, so a line that opens `<details>` and `<summary>` together is split after `<details>`.
function splitDetailsOpenings(
  source: string,
  insideText: (offset: number) => boolean,
): { readonly source: string; readonly breaks: ReadonlyArray<LineBreak> } {
  const breaks: LineBreak[] = []
  let fence: string | undefined
  let offset = 0
  const split = source.split("\n").map((text, at) => {
    const start = offset
    offset += text.length + 1
    const marker = FENCE.exec(text)?.[1]
    if (fence !== undefined) {
      if (
        marker !== undefined &&
        marker.startsWith(fence.slice(0, 1)) &&
        marker.length >= fence.length
      )
        fence = undefined
      return text
    }
    if (marker !== undefined) {
      fence = marker
      return text
    }
    const opening = DETAILS_THEN_SUMMARY.exec(text)?.[1]
    if (opening === undefined || DETAILS_CLOSED.test(text) || insideText(start + opening.length))
      return text
    breaks.push({ line: at + 1, column: opening.length + 1, offset: start + opening.length })
    return `${opening}\n${text.slice(opening.length)}`
  })
  return { source: split.join("\n"), breaks }
}

/** Where MDX reads inline code, an expression, an ESM block or an attribute, from its tokens alone, so a tag left open does not fail the read. */
function textSpans(source: string): ReadonlyArray<OffsetRange> | undefined {
  const spans: OffsetRange[] = []
  const none = () => {}
  const keep = (token: {
    readonly start: { readonly offset: number }
    readonly end: { readonly offset: number }
  }) => {
    spans.push({ start: token.start.offset, end: token.end.offset })
  }
  try {
    mdxPipeline(expressionReader(MAX_NESTING))
      .use(function (this) {
        this.data().fromMarkdownExtensions = [
          {
            enter: Object.fromEntries(TEXT_TOKENS.map((type) => [type, none])),
            exit: Object.fromEntries(TEXT_TOKENS.map((type) => [type, keep])),
          },
        ]
      })
      .freeze()
      .parse(source)
  } catch {
    return undefined
  }
  return spans
}

function originalPoint(breaks: ReadonlyArray<LineBreak>, { line, column, offset }: Point): Point {
  const before = breaks.filter((at, index) => at.line + index + 1 <= line)
  const last = before.at(-1)
  const onSecondHalf = last !== undefined && last.line + before.length === line
  return {
    line: line - before.length,
    column: onSecondHalf ? column + last.column - 1 : column,
    ...(offset === undefined
      ? {}
      : { offset: offset - breaks.filter((at, index) => at.offset + index < offset).length }),
  }
}

function positionedIn(tree: MdxNode, breaks: ReadonlyArray<LineBreak>): MdxNode {
  const pending: MdxNode[] = [tree]
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.position !== undefined)
      Object.assign(node, {
        position: {
          start: originalPoint(breaks, node.position.start),
          end: originalPoint(breaks, node.position.end),
        },
      })
    pending.push(...(node.children ?? []), ...(node.attributes ?? []))
    if (Predicate.isNotNullish(node.value) && typeof node.value !== "string")
      pending.push(node.value)
  }
  return tree
}

function placedIn(parsed: Parsed, breaks: ReadonlyArray<LineBreak>): Parsed {
  const place = ({ line, column }: Position): Position => {
    const { line: originalLine, column: originalColumn } = originalPoint(breaks, { line, column })
    return { line: originalLine, column: originalColumn }
  }
  if ("tree" in parsed) return { tree: positionedIn(parsed.tree, breaks) }
  if ("tooDeep" in parsed)
    return { tooDeep: { start: place(parsed.tooDeep.start), end: place(parsed.tooDeep.end) } }
  if ("tooSlow" in parsed)
    return { tooSlow: { of: parsed.tooSlow.of, at: place(parsed.tooSlow.at) } }
  const { reason, at } = parsed.problem
  return {
    problem: {
      reason: reason.replace(REASON_SPAN, (_, ...[startLine, startColumn, endLine, endColumn]) => {
        const start = place({ line: Number(startLine), column: Number(startColumn) })
        const end = place({ line: Number(endLine), column: Number(endColumn) })
        return `(${start.line}:${start.column}-${end.line}:${end.column})`
      }),
      at: place(at),
    },
  }
}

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

/** Electron's main process runs out of stack sending the window a tree about 500 deep. */
export const MAX_NESTING = 100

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

export class TooDeep extends Error {
  readonly node: MdxNode

  constructor(node: MdxNode) {
    super(`Nested more than ${MAX_NESTING} levels deep.`)
    this.node = node
  }
}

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

function nestedTooDeep(tree: MdxNode): MdxNode | undefined {
  const pending: Array<readonly [MdxNode, number]> = [[tree, 0]]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [node, depth] = next
    if (depth > MAX_NESTING) return node
    for (const child of [...(node.children ?? [])].reverse()) pending.push([child, depth + 1])
  }
  return undefined
}

function syntaxProblem(error: unknown): SyntaxProblem {
  // Workaround: Bun 1.4.3's JavaScriptCore gives every Error a `line`, so `reason` is what marks a VFileMessage (https://github.com/oven-sh/WebKit/blob/0c06faadf65bf8e8c8ad3a5a8aca83e1e9ed653f/Source/JavaScriptCore/runtime/ErrorInstance.cpp#L498).
  if (error instanceof Error && "reason" in error && typeof error.reason === "string") {
    // MDX gives a tag left open no place, only its span at the end of the reason: "(3:1-3:30)".
    const [, inReason = "1", columnInReason = "1"] =
      /\((\d+):(\d+)(?:-\d+:\d+)?\)$/.exec(error.reason) ?? []
    const line = "line" in error && typeof error.line === "number" ? error.line : Number(inReason)
    const column =
      "column" in error && typeof error.column === "number" ? error.column : Number(columnInReason)
    // MDX says only "Could not parse expression with acorn", and keeps acorn's reason as the cause.
    const reason =
      "ruleId" in error && error.ruleId === "acorn" && error.cause instanceof Error
        ? error.cause.message
        : error.reason
    return {
      reason: markedInvisible(reason),
      at: { line: Math.max(line, 1), column: Math.max(column, 1) },
    }
  }
  return { reason: markedInvisible(String(error)), at: { line: 1, column: 1 } }
}

export function attributeValue(value: MdxNode["value"]): PropValue | undefined {
  if (value === null || value === undefined) return true
  if (typeof value === "string") return value.replaceAll("\r\n", "\n")
  const [statement, ...rest] = value.data?.estree?.body ?? []
  return statement?.type === "ExpressionStatement" && rest.length === 0
    ? literalValue(statement.expression)
    : undefined
}

export function expressionValue(node: MdxNode): PropValue | undefined {
  const [statement, ...rest] = node.data?.estree?.body ?? []
  return statement?.type === "ExpressionStatement" && rest.length === 0
    ? literalValue(statement.expression)
    : undefined
}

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

const FRONT_MATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/

export function splitFrontMatter(source: string): {
  readonly yaml: string | undefined
  readonly body: string
} {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source
  const match = FRONT_MATTER.exec(text)
  if (!match) return { yaml: undefined, body: source }
  const lineBreaks = match[0].split("\n").length - 1
  return { yaml: match[1] ?? "", body: "\n".repeat(lineBreaks) + text.slice(match[0].length) }
}
