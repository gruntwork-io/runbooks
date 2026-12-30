import { Predicate } from "effect"
import { Parser, tokTypes } from "acorn"
import acornJsx from "acorn-jsx"
import type remarkMdx from "remark-mdx"
import type { Position } from "./configError.ts"

type Acorn = NonNullable<NonNullable<Parameters<typeof remarkMdx>[0]>["acorn"]>
type Program = ReturnType<Acorn["parse"]>
type Expression = ReturnType<Acorn["parseExpressionAt"]>

export const MAX_EXPRESSION_WORK = 5_000_000

const STEPS_PER_CHARACTER = 12

declare module "acorn" {
  interface Parser {
    type: TokenType
    next(ignoreEscapeSequenceInKeyword?: boolean): void
  }
}

const jsx = Parser.extend(acornJsx())

const OPENING = new Set([
  tokTypes.bracketL,
  tokTypes.braceL,
  tokTypes.parenL,
  tokTypes.dollarBraceL,
])
const CLOSING = new Set([tokTypes.bracketR, tokTypes.braceR, tokTypes.parenR])

class NestsTooDeep extends Error {}

const OUT_OF_STACK = /^Not enough stack space to parse input \(\d+:\d+\)$/

/** acorn calls itself for each nested bracket, and out of stack raises a SyntaxError told only by its words. */
const nestsTooDeep = (error: unknown): boolean =>
  error instanceof NestsTooDeep ||
  error instanceof RangeError ||
  (error instanceof SyntaxError && OUT_OF_STACK.test(error.message))

const readUnlessTooDeep = <Read>(read: () => Read): Read | undefined => {
  try {
    return read()
  } catch (error) {
    if (nestsTooDeep(error)) return undefined
    throw error
  }
}

const nestingAtMost =
  (most: number) =>
  (Base: typeof Parser): typeof Parser =>
    class extends Base {
      private depth = 0

      override next(ignoreEscapeSequenceInKeyword?: boolean): void {
        if (OPENING.has(this.type)) {
          if (++this.depth > most) throw new NestsTooDeep()
        } else if (CLOSING.has(this.type)) this.depth--
        super.next(ignoreEscapeSequenceInKeyword)
      }
    }

const parsers = new Map<number, typeof Parser>()

/** Kept: a class made per parse is new to the engine's compiled code, and about 40% slower. */
function parserFor(nesting: number): typeof Parser {
  const kept = parsers.get(nesting)
  if (kept !== undefined) return kept
  const made = jsx.extend(nestingAtMost(nesting))
  parsers.set(nesting, made)
  return made
}

export type Unread = "tooSlow" | "tooDeep"

export interface ExpressionReader {
  readonly acorn: Acorn
  readonly unreadAt: () => { readonly at: Position; readonly why: Unread } | undefined
  readonly spent: () => number
}

/** MDX parses an expression again at each `}`, so `n` braces over `m` characters cost `n * m`. */
export function expressionReader(nesting: number): ExpressionReader {
  const parser = parserFor(nesting)
  let spent = 0
  let unread: { readonly node: Expression | Program; readonly why: Unread } | undefined

  const nodesIn = (tree: object, most: number): number => {
    let count = 0
    const pending: unknown[] = [tree]
    for (let next = pending.pop(); next !== undefined && count <= most; next = pending.pop()) {
      if (!Predicate.isObjectOrArray(next)) continue
      if ("type" in next && typeof next.type === "string") count++
      // One at a time: an engine spreads only so many values into one call, and a node holds as many as it is written.
      for (const part of Object.values(next)) pending.push(part)
    }
    return count
  }

  const fits = (value: string, tree: object): boolean => {
    let places = 1
    for (const char of value) if (char === "\n" || char === "}") places++
    const nodes = nodesIn(
      tree,
      Math.ceil(((MAX_EXPRESSION_WORK - spent) * STEPS_PER_CHARACTER) / places),
    )
    spent += (nodes * places) / STEPS_PER_CHARACTER
    return spent <= MAX_EXPRESSION_WORK
  }

  const standIn = <Node extends Expression | Program>(node: Node, why: Unread): Node => {
    unread ??= { node, why }
    return node
  }

  const acorn: Acorn = {
    parse(value, options) {
      const empty = (why: Unread) =>
        standIn<Program>(
          {
            type: "Program",
            body: [],
            sourceType: "module",
            start: 0,
            end: value.length,
          },
          why,
        )
      if (unread !== undefined || (spent += value.length) > MAX_EXPRESSION_WORK)
        return empty("tooSlow")
      const program = readUnlessTooDeep(() => parser.parse(value, options))
      if (program === undefined) return empty("tooDeep")
      return fits(value, program) ? program : empty("tooSlow")
    },
    parseExpressionAt(value, index, options) {
      const empty = (why: Unread) =>
        standIn<Expression>(
          {
            type: "Literal",
            value: null,
            raw: "null",
            start: index,
            end: value.length,
          },
          why,
        )
      if (unread !== undefined || (spent += value.length) > MAX_EXPRESSION_WORK)
        return empty("tooSlow")
      const expression = readUnlessTooDeep(() => parser.parseExpressionAt(value, index, options))
      if (expression === undefined) return empty("tooDeep")
      return fits(value, expression) ? expression : empty("tooSlow")
    },
  }

  return {
    acorn,
    spent: () => spent,
    // MDX counts a node's column from 0, and an expression starts one past its `{`.
    unreadAt: () => {
      const start = unread?.node.loc?.start
      return unread === undefined || start === undefined
        ? undefined
        : { why: unread.why, at: { line: start.line, column: Math.max(start.column, 1) } }
    },
  }
}
