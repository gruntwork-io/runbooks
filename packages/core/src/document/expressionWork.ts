/**
 * The JavaScript parser MDX reads each `{...}` with, held to a budget of
 * work for the whole runbook, and to a depth its brackets may nest to.
 *
 * MDX parses an expression at each `}` it meets, with all of the expression
 * so far, until one of those parses. An expression of `n` closing braces
 * over `m` characters costs `n * m`: 80 KB of template literals chained
 * with `+` took 40 s. And a parse that succeeds walks the expression's lines
 * for the place of each node of its tree, so an array of many lines costs
 * its nodes times its lines. The budget counts the characters each parse
 * is given, and those walks. Once it is spent, each expression is accepted
 * unread, which ends it where it stands, so the rest of the runbook reads
 * as fast as a runbook of short expressions, and `unreadAt` says where the
 * first was left unread, for the parse to refuse the runbook there.
 *
 * acorn reads a `[`, `{`, `(` or `${` inside another by calling itself, so
 * an expression that nests deep runs it out of stack. In a new process,
 * Node 24 reads 581 `(` or 632 `[` inside one another and no more, and Bun
 * 1.4 reads 3,988 or about 4,300; after many reads each reads a little more or
 * less (Node 683 and 1,171, Bun 3,126). An expression that nests more than
 * a limit the parse gives is left unread in the same way, before acorn
 * reads it. A chain with no bracket to count, such as `a=>a=>...` (544 under
 * Node 24, 3,511 under Bun 1.4), runs it out of stack all the same, and is
 * left unread when acorn throws the `RangeError` of a stack that ran out.
 */
import { Parser, tokTypes } from "acorn"
import acornJsx from "acorn-jsx"
import type remarkMdx from "remark-mdx"
import type { Position } from "./configError.ts"

type Acorn = NonNullable<NonNullable<Parameters<typeof remarkMdx>[0]>["acorn"]>
type Program = ReturnType<Acorn["parse"]>
type Expression = ReturnType<Acorn["parseExpressionAt"]>

/**
 * The most a runbook's expressions may cost to read, in characters parsed:
 * 0.25 to 0.5 s of a laptop's time, over the six shapes of expression
 * measured. Each of the repository's 176 runbooks and docs pages costs under
 * 10,000, and an expression of 1,000 `}` over 10 KB costs about this much.
 */
export const MAX_EXPRESSION_WORK = 5_000_000

/** How many steps of a walk of the lines cost as much as reading a character. */
const STEPS_PER_CHARACTER = 12

declare module "acorn" {
  /** What a plugin reads of the parser it extends: the type of the token it is at, and the move past it. */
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

/** Thrown out of a parse that nests more than it may. */
class NestsTooDeep extends Error {}

/**
 * Whether `error`, thrown by acorn, says the expression nests too deep to
 * read: it counted past the limit, or its stack ran out, which is a
 * `RangeError` under every engine we run on and nothing else acorn throws.
 * Its type says so: its words differ by engine.
 */
const nestsTooDeep = (error: unknown): boolean =>
  error instanceof NestsTooDeep || error instanceof RangeError

/**
 * What `read`, a call of acorn's parser, gives, or undefined where it
 * stopped because the expression nests too deep to read. Only acorn's call
 * is guarded: a `RangeError` of the budget's own, or of any code after it,
 * is not an expression that nests too deep.
 */
const readUnlessTooDeep = <Read>(read: () => Read): Read | undefined => {
  try {
    return read()
  } catch (error) {
    if (nestsTooDeep(error)) return undefined
    throw error
  }
}

/**
 * A parser that stops, as it moves past the `[`, `{`, `(` or `${` that opens
 * a level more than `most`, before it calls itself once more for it. One
 * class for each `most`, kept: a class made for each parse is one the
 * engine's compiled code for the parser doesn't know, and reads about 40%
 * slower.
 */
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

/** The parser that reads at most `nesting` levels deep. */
function parserFor(nesting: number): typeof Parser {
  const kept = parsers.get(nesting)
  if (kept !== undefined) return kept
  const made = jsx.extend(nestingAtMost(nesting))
  parsers.set(nesting, made)
  return made
}

/** Why an expression was left unread: it costs too much to read, or nests too deep. */
export type Unread = "tooSlow" | "tooDeep"

/** The acorn to give the MDX parser, and where it left an expression unread, if it did. */
export interface ExpressionReader {
  readonly acorn: Acorn
  /** The `{` of the first expression left unread, and why. */
  readonly unreadAt: () => { readonly at: Position; readonly why: Unread } | undefined
}

/**
 * A new budget of `MAX_EXPRESSION_WORK` for one parse, and a limit of
 * `nesting` levels of brackets in one expression.
 */
export function expressionReader(nesting: number): ExpressionReader {
  const parser = parserFor(nesting)
  let spent = 0
  let unread: { readonly node: Expression | Program; readonly why: Unread } | undefined

  /** How many nodes `tree` holds, counted no further than `most`. */
  const nodesIn = (tree: object, most: number): number => {
    let count = 0
    const pending: unknown[] = [tree]
    for (let next = pending.pop(); next !== undefined && count <= most; next = pending.pop()) {
      if (typeof next !== "object" || next === null) continue
      if ("type" in next && typeof next.type === "string") count++
      // One at a time: an engine spreads only so many values into a call, and a node holds as many as it is written.
      for (const part of Object.values(next)) pending.push(part)
    }
    return count
  }

  /** Whether the walks of the lines that place `tree`'s nodes in `value` fit what is left. */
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

  /** `node`, which stands for an expression left unread for `why`; the first is remembered. */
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
    // MDX places a node's column from 0, and an expression starts after its `{`.
    unreadAt: () => {
      const start = unread?.node.loc?.start
      return unread === undefined || start === undefined
        ? undefined
        : { why: unread.why, at: { line: start.line, column: Math.max(start.column, 1) } }
    },
  }
}
