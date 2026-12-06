import { describe, expect, it } from "bun:test"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS, tooMuchMarkdown } from "./markdownWork.ts"

/** A runbook of `lines` repeated `count` times, after a heading and a blank line. */
const repeated = (lines: string, count: number) => `# Deploy\n\n${lines.repeat(count)}`

/** The first line of what `repeated` adds: the third. */
const FIRST = 3

describe("tooMuchMarkdown", () => {
  describe("the list items a quote holds", () => {
    it.each([
      ["a list in a quote", "> - a\n", 3],
      ["a numbered list in a quote", "> 1. a\n", 3],
      ["a list in a quote with no space after its mark", ">- a\n", 2],
      ["a list in a quote in a quote", "> > - a\n", 5],
      ["a list in quotes with no space between them", ">> - a\n", 4],
      ["a list in a quote that a space opens", "  > - a\n", 5],
      ["a list in a quote that a tab opens", "\t> - a\n", 4],
    ])("counts the items of %s, and names the one past the limit", (_what, line, column) => {
      expect(tooMuchMarkdown(repeated(line, MAX_LIST_ITEMS))).toBeUndefined()
      expect(tooMuchMarkdown(repeated(line, MAX_LIST_ITEMS + 1))).toEqual({
        of: "listItems",
        at: { line: FIRST + MAX_LIST_ITEMS, column },
      })
    })
  })

  describe("a fenced block indented under a list item", () => {
    /** A numbered step with a script of `count` lines of marks under it, indented by `spaces`. */
    const step = (spaces: number, count: number) => {
      const indent = " ".repeat(spaces)
      return `1. Run it\n${indent}\`\`\`sh\n${`${indent}[[ -f a ]] | b *\n`.repeat(count)}${indent}\`\`\`\n`
    }

    it.each([2, 3, 4, 8])(
      "holds code, whose marks are not counted, indented by %d spaces",
      (spaces) => {
        expect(tooMuchMarkdown(repeated(step(spaces, 3_000), 1))).toBeUndefined()
      },
    )

    it("ends at a closing fence of any indentation, and the items after it count again", () => {
      // The step is the first item, so the last of the 5,000 after the fence is the one past the limit.
      const closed = `1. Run it\n    \`\`\`sh\n${"    - a\n".repeat(6_000)}         \`\`\`\n${"- a\n".repeat(MAX_LIST_ITEMS)}`
      expect(tooMuchMarkdown(repeated(closed, 1))).toEqual({
        of: "listItems",
        at: { line: FIRST + 2 + 6_000 + 1 + MAX_LIST_ITEMS - 1, column: 1 },
      })
    })
  })

  describe("a fenced block in a quote", () => {
    /** A fenced block in a quote of `count` lines of marks. */
    const quotedCode = (count: number) => `> \`\`\`sh\n${"> * a | [b]\n".repeat(count)}> \`\`\`\n`

    it("holds code, whose marks and list-like lines are not counted", () => {
      expect(tooMuchMarkdown(repeated(quotedCode(4_000), 1))).toBeUndefined()
      expect(
        tooMuchMarkdown(repeated(`> \`\`\`\n${"> - a\n".repeat(MAX_LIST_ITEMS + 1)}> \`\`\`\n`, 1)),
      ).toBeUndefined()
    })

    it("ends where the quote does, as a line without its marker is no part of it", () => {
      const unclosed = `> \`\`\`sh\n> a\n\n${"- a\n".repeat(MAX_LIST_ITEMS + 1)}`
      expect(tooMuchMarkdown(repeated(unclosed, 1))).toEqual({
        of: "listItems",
        at: { line: FIRST + 3 + MAX_LIST_ITEMS, column: 1 },
      })
    })

    it("ends where the quote does, so a quote after it is a new one and counts", () => {
      const unclosed = `> \`\`\`sh\n> a\n\n${"> - a\n".repeat(MAX_LIST_ITEMS + 1)}`
      expect(tooMuchMarkdown(repeated(unclosed, 1))).toEqual({
        of: "listItems",
        at: { line: FIRST + 3 + MAX_LIST_ITEMS, column: 3 },
      })
    })

    it("ends only at a closing fence at its own depth: a deeper one is its code", () => {
      // The quote's `> ```` is code in the fence, and `> * a | [b]` stays in it.
      const deeper = `> \`\`\`sh\n> > \`\`\`\n${"> * a | [b]\n".repeat(4_000)}> \`\`\`\n`
      expect(tooMuchMarkdown(repeated(deeper, 1))).toBeUndefined()
      // Closed, the lines after it count again.
      const after = `${deeper}${"- a\n".repeat(MAX_LIST_ITEMS + 1)}`
      expect(tooMuchMarkdown(repeated(after, 1))?.of).toBe("listItems")
    })
  })

  describe("the list markers", () => {
    it.each([
      ["- a", true],
      ["+ a", true],
      ["* a", true],
      ["1. a", true],
      ["1) a", true],
      ["123456789. a", true],
      ["-\ta", true],
      ["-", true],
      ["-\r", true],
      ["   - a", true],
      ["1234567890. a", false],
      ["-a", false],
      ["1.a", false],
      ["1: a", false],
      ["a - b", false],
    ])("takes %j for a list item: %p", (line, isItem) => {
      expect(tooMuchMarkdown(repeated(`${line}\n`, MAX_LIST_ITEMS))).toBeUndefined()
      expect(tooMuchMarkdown(repeated(`${line}\n`, MAX_LIST_ITEMS + 1))?.of).toBe(
        isItem ? "listItems" : undefined,
      )
    })
  })

  describe("a fenced block", () => {
    /** One past the list items a runbook may hold. */
    const past = "- a\n".repeat(MAX_LIST_ITEMS + 1)

    it.each([
      ["backticks", "```", "```"],
      ["tildes", "~~~", "~~~"],
      ["four backticks, closed by five", "````", "`````"],
      ["backticks and an info string", "```sh", "```"],
      ["tildes and an info string that holds a backtick", "~~~a`b", "~~~"],
    ])("of %s holds its lines, and what follows its close counts", (_what, open, close) => {
      expect(tooMuchMarkdown(repeated(`${open}\n${past}${close}\n`, 1))).toBeUndefined()
      expect(tooMuchMarkdown(repeated(`${open}\n${close}\n${past}`, 1))?.of).toBe("listItems")
    })

    it.each([
      ["a shorter fence", "````", "```"],
      ["a fence of the other character", "```", "~~~"],
      ["a fence with text after it", "```", "``` sh"],
    ])("is not closed by %s", (_what, open, notClose) => {
      expect(tooMuchMarkdown(repeated(`${open}\n${notClose}\n${past}`, 1))).toBeUndefined()
    })

    it.each([
      ["backticks with a backtick in the info string, which is code in a line", "```a`b"],
      ["two backticks", "``"],
      ["two tildes", "~~"],
    ])("is not opened by %s", (_what, open) => {
      expect(tooMuchMarkdown(repeated(`${open}\n${past}`, 1))?.of).toBe("listItems")
    })
  })

  describe("the marks", () => {
    it.each([["["], ["*"], ["~"], ["|"], ["_"]])(
      "count %s, and name the one past the limit",
      (mark) => {
        expect(tooMuchMarkdown(repeated(`${mark}a `, MAX_INLINE_MARKS))).toBeUndefined()
        expect(tooMuchMarkdown(repeated(`${mark}a `, MAX_INLINE_MARKS + 1))).toEqual({
          of: "marks",
          // The 3,001st, the first of the three characters of its repeat.
          at: { line: FIRST, column: 3 * MAX_INLINE_MARKS + 1 },
        })
      },
    )

    it("name a mark in a quote by where it is in the line", () => {
      expect(tooMuchMarkdown(repeated(`> ${"*a ".repeat(MAX_INLINE_MARKS + 1)}`, 1))).toEqual({
        of: "marks",
        at: { line: FIRST, column: 2 + 3 * MAX_INLINE_MARKS + 1 },
      })
    })

    it.each([
      ["_a ", "at the start of a word", true],
      ["a_ ", "at the end of a word", true],
      ["a_b ", "inside a word", false],
      ["1_2 ", "inside a number", false],
    ])("count an underscore of %j, %s: %p", (text, _where, counts) => {
      expect(tooMuchMarkdown(repeated(text, MAX_INLINE_MARKS + 1))?.of).toBe(
        counts ? "marks" : undefined,
      )
    })
  })
})
