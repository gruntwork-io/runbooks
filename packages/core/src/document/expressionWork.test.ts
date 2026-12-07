import { describe, expect, it } from "bun:test"
import { expressionReader as readerWith, MAX_EXPRESSION_WORK } from "./expressionWork.ts"
import { spreadLimit } from "../test-utils/spreadLimit.ts"
import { MAX_NESTING } from "./mdx.ts"

const OPTIONS = { ecmaVersion: "latest", sourceType: "module", locations: true } as const

const expressionReader = () => readerWith(MAX_NESTING)

type Reader = ReturnType<typeof expressionReader>

/** A string literal of `length` characters, quotes included. */
const literal = (length: number) => `"${"a".repeat(length - 2)}"`

/** Whether `reader` read `text` as an expression: what it leaves unread it stands in for with the literal `null`. */
const expressionRead = (reader: Reader, text: string) => {
  const node = reader.acorn.parseExpressionAt(text, 0, OPTIONS)
  return node.type === "Literal" && node.raw !== "null"
}

/** Whether `reader` read `text` as a program: what it leaves unread it stands in for with one that holds nothing. */
const programRead = (reader: Reader, text: string) =>
  reader.acorn.parse(text, OPTIONS).body.length > 0

/** Where MDX places a node it was given, which it does for the stand-in of an expression left unread. */
const PLACE = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } }

/** Why `reader` left the expression `text` unread: undefined if it read it. */
const whyUnread = (reader: Reader, text: string) => {
  const node = reader.acorn.parseExpressionAt(text, 0, OPTIONS)
  if (node.type === "Literal" && node.raw === "null") node.loc = PLACE
  return reader.unreadAt()?.why
}

describe("expressionReader", () => {
  // A read costs the characters it is given, and the nodes of what it reads
  // times the places they are found by (its lines and closing braces) over
  // 12. A literal is one node and the program of one three, so a literal
  // with 1,199 places, or a program with 399, costs 100 more than the
  // characters it is given.
  describe.each([
    ["an expression", expressionRead, 1_199, ["\n", "}"]],
    ["a program", programRead, 399, ["\n"]],
  ])("the budget of %s", (_what, read, places, kinds) => {
    /** A text whose read costs `cost`, its places `place`. */
    const costing = (cost: number, place: string) =>
      `${literal(cost - 100 - places)}${place.repeat(places)}`

    for (const place of kinds)
      it(`takes a read that costs it all, its places ${JSON.stringify(place)}, and not one more`, () => {
        expect(read(expressionReader(), costing(MAX_EXPRESSION_WORK, place))).toBe(true)
        expect(read(expressionReader(), costing(MAX_EXPRESSION_WORK + 1, place))).toBe(false)
      })

    it("counts the first line of a text as a place, so one more break than that is over the budget", () => {
      // Costs MAX_EXPRESSION_WORK and a twelfth of a node, or a quarter for the program's three.
      const text = `${literal(MAX_EXPRESSION_WORK - 100 - places - 1)}${"\n".repeat(places + 1)}`
      expect(read(expressionReader(), text)).toBe(false)
    })

    it("is one budget for every read, not one for each", () => {
      const reader = expressionReader()
      expect(read(reader, costing(3_000_000, "\n"))).toBe(true)
      expect(read(reader, costing(2_000_000, "\n"))).toBe(true)
      // None left.
      expect(read(reader, costing(5_000, "\n"))).toBe(false)
      const over = expressionReader()
      expect(read(over, costing(3_000_000, "\n"))).toBe(true)
      expect(read(over, costing(2_000_001, "\n"))).toBe(false)
    })

    it("reads a text as long as the budget, for the syntax error it gives, and leaves a longer one unread", () => {
      // Unclosed, so it does not parse.
      expect(() => read(expressionReader(), `(${"a".repeat(MAX_EXPRESSION_WORK - 1)}`)).toThrow(
        SyntaxError,
      )
      expect(read(expressionReader(), `(${"a".repeat(MAX_EXPRESSION_WORK)}`)).toBe(false)
    })
  })

  describe("the nesting of an expression", () => {
    const down = (open: string, close: string, levels: number) =>
      `${open.repeat(levels)}1${close.repeat(levels)}`

    it.each([
      ["arrays", "[", "]"],
      ["objects", "{a:", "}"],
      ["parentheses", "(", ")"],
      ["templates", "`${", "}`"],
    ])(
      "reads %s nested as deep as it is given, and leaves one level more unread",
      (_what, open, close) => {
        expect(whyUnread(expressionReader(), down(open, close, MAX_NESTING))).toBeUndefined()
        expect(whyUnread(expressionReader(), down(open, close, MAX_NESTING + 1))).toBe("tooDeep")
      },
    )

    it("leaves a chain in a program unread the same way, as it does one in an expression", () => {
      const over = expressionReader()
      const program = over.acorn.parse(`export const a = ${"a=>".repeat(20_000)}c`, OPTIONS)
      expect(program.body).toEqual([])
      program.loc = PLACE
      expect(over.unreadAt()?.why).toBe("tooDeep")
    })

    it("leaves a program unread the same way", () => {
      const over = expressionReader()
      const program = over.acorn.parse(
        `export const a = ${down("[", "]", MAX_NESTING + 1)}`,
        OPTIONS,
      )
      expect(program.body).toEqual([])
      program.loc = PLACE
      expect(over.unreadAt()?.why).toBe("tooDeep")
      const fits = expressionReader()
      expect(
        fits.acorn.parse(`export const a = ${down("[", "]", MAX_NESTING)}`, OPTIONS).body,
      ).toHaveLength(1)
      expect(fits.unreadAt()).toBeUndefined()
    })

    it("counts what is nested where the text stops, as MDX reads an expression one closing brace at a time", () => {
      expect(whyUnread(expressionReader(), "[".repeat(MAX_NESTING + 1))).toBe("tooDeep")
    })

    it("counts no bracket in a string or a template's text", () => {
      const quoted = `["${"[{(".repeat(MAX_NESTING)}", '${"(".repeat(MAX_NESTING)}', \`${"{".repeat(MAX_NESTING)}\`]`
      expect(whyUnread(expressionReader(), quoted)).toBeUndefined()
    })

    it("leaves a chain unread that runs acorn out of stack, by the error's type, as it does a count past the limit", () => {
      expect(whyUnread(expressionReader(), `${"a=>".repeat(20_000)}c`)).toBe("tooDeep")
      expect(whyUnread(expressionReader(), `${"a?b:".repeat(20_000)}c`)).toBe("tooDeep")
      // A text acorn can't read for another reason is still its syntax error.
      expect(() => whyUnread(expressionReader(), "a=>(")).toThrow(SyntaxError)
    })

    it("remembers the first it left unread, whatever the reason", () => {
      const reader = expressionReader()
      expect(whyUnread(reader, "[".repeat(MAX_NESTING + 1))).toBe("tooDeep")
      expect(whyUnread(reader, "1")).toBe("tooDeep")
      expect(whyUnread(expressionReader(), literal(MAX_EXPRESSION_WORK + 1))).toBe("tooSlow")
    })
  })
})

// What the budget counts of a tree is made by looking at each node's parts, and a flat expression
// has as many parts to a node as an author writes: the most an engine spreads into a call is
// about 124,000 under Node 24 and 638,000 under Bun 1.4. An expression that is long and nests
// little is read, not left unread as too deep.
describe("an expression of many parts", () => {
  const past = spreadLimit() + 1_000

  it.each([
    ["elements of an array", (count: number) => `[${"1,".repeat(count)}1]`],
    ["holes of an array", (count: number) => `[${",".repeat(count)}]`],
    ["arguments of a call", (count: number) => `f(${"a,".repeat(count)}a)`],
  ])("is read past the %s one call takes spread", (_what, flat) => {
    expect(whyUnread(expressionReader(), flat(past))).toBeUndefined()
  })

  // Only acorn's own `RangeError` says an expression nests too deep. The budget's check, which comes
  // after, reads the text through its iterator: a text whose iterator throws one stands for a
  // `RangeError` of the reader's own, which is no nesting and is thrown as what it is.
  it("is not left unread as too deep for a RangeError of the reader's own, after acorn read it", () => {
    const text = Object.assign(new String("[1]"), {
      [Symbol.iterator]: (): never => {
        throw new RangeError("the reader's own")
      },
    })
    expect(() =>
      expressionReader().acorn.parseExpressionAt(text as unknown as string, 0, OPTIONS),
    ).toThrow(RangeError)
    expect(() => expressionReader().acorn.parse(text as unknown as string, OPTIONS)).toThrow(
      RangeError,
    )
  })
})
