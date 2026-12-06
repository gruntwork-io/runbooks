import { describe, expect, it } from "bun:test"
import { expressionReader, MAX_EXPRESSION_WORK } from "./expressionWork.ts"

const OPTIONS = { ecmaVersion: "latest", sourceType: "module", locations: true } as const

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
})
