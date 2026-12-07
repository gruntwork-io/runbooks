/**
 * The JavaScript parser MDX reads each `{...}` with, held to a budget of
 * work for the whole runbook.
 *
 * MDX parses an expression at each `}` it meets, with all of the expression
 * so far, until one of those parses. An expression of `n` closing braces
 * over `m` characters costs `n * m`: 80 KB of template literals chained
 * with `+` took 40 s. And a parse that succeeds walks the expression's lines
 * for the place of each node of its tree, so an array of many lines costs
 * its nodes times its lines. The budget counts the characters each parse
 * is given, and those walks. Once it is spent, each expression is accepted
 * unread, which ends it where it stands, so the rest of the runbook reads
 * as fast as a runbook of short expressions, and `refusedAt` says where the
 * first was left unread, for the parse to refuse the runbook there.
 */
import { Parser } from "acorn"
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

const parser = Parser.extend(acornJsx())

/** The acorn to give the MDX parser, and where it left an expression unread, if it did. */
export interface ExpressionReader {
  readonly acorn: Acorn
  /** The `{` of the first expression left unread. */
  readonly unreadAt: () => Position | undefined
}

/** A new budget of `MAX_EXPRESSION_WORK`, for one parse. */
export function expressionReader(): ExpressionReader {
  let spent = 0
  let unread: Expression | Program | undefined

  /** How many nodes `tree` holds, counted no further than `most`. */
  const nodesIn = (tree: object, most: number): number => {
    let count = 0
    const pending: unknown[] = [tree]
    for (let next = pending.pop(); next !== undefined && count <= most; next = pending.pop()) {
      if (typeof next !== "object" || next === null) continue
      if ("type" in next && typeof next.type === "string") count++
      pending.push(...Object.values(next))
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

  /** `node`, which stands for an expression left unread; the first is remembered. */
  const standIn = <Node extends Expression | Program>(node: Node): Node => {
    unread ??= node
    return node
  }

  const acorn: Acorn = {
    parse(value, options) {
      const empty = () =>
        standIn<Program>({
          type: "Program",
          body: [],
          sourceType: "module",
          start: 0,
          end: value.length,
        })
      if (unread !== undefined || (spent += value.length) > MAX_EXPRESSION_WORK) return empty()
      const program = parser.parse(value, options)
      return fits(value, program) ? program : empty()
    },
    parseExpressionAt(value, index, options) {
      const empty = () =>
        standIn<Expression>({
          type: "Literal",
          value: null,
          raw: "null",
          start: index,
          end: value.length,
        })
      if (unread !== undefined || (spent += value.length) > MAX_EXPRESSION_WORK) return empty()
      const expression = parser.parseExpressionAt(value, index, options)
      return fits(value, expression) ? expression : empty()
    },
  }

  return {
    acorn,
    // MDX places a node's column from 0, and an expression starts after its `{`.
    unreadAt: () => {
      const start = unread?.loc?.start
      return start === undefined
        ? undefined
        : { line: start.line, column: Math.max(start.column, 1) }
    },
  }
}
