import { describe, expect, it } from "bun:test"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS, tooMuchMarkdown } from "./markdownWork.ts"
import { MAX_NESTING } from "./mdx.ts"

/** What `source` holds more of than a runbook may, with the nesting a runbook may have. */
const tooMuchMarkdownOf = (source: string) => tooMuchMarkdown(source, MAX_NESTING)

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
      expect(tooMuchMarkdownOf(repeated(line, MAX_LIST_ITEMS))).toBeUndefined()
      expect(tooMuchMarkdownOf(repeated(line, MAX_LIST_ITEMS + 1))).toEqual({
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
        expect(tooMuchMarkdownOf(repeated(step(spaces, 3_000), 1))).toBeUndefined()
      },
    )

    it("ends at a closing fence of any indentation, and the items after it count again", () => {
      // The step is the first item, so the last of the 5,000 after the fence is the one past the limit.
      const closed = `1. Run it\n    \`\`\`sh\n${"    - a\n".repeat(6_000)}         \`\`\`\n${"- a\n".repeat(MAX_LIST_ITEMS)}`
      expect(tooMuchMarkdownOf(repeated(closed, 1))).toEqual({
        of: "listItems",
        at: { line: FIRST + 2 + 6_000 + 1 + MAX_LIST_ITEMS - 1, column: 1 },
      })
    })
  })

  describe("a fenced block in a quote", () => {
    /** A fenced block in a quote of `count` lines of marks. */
    const quotedCode = (count: number) => `> \`\`\`sh\n${"> * a | [b]\n".repeat(count)}> \`\`\`\n`

    it("holds code, whose marks and list-like lines are not counted", () => {
      expect(tooMuchMarkdownOf(repeated(quotedCode(4_000), 1))).toBeUndefined()
      expect(
        tooMuchMarkdownOf(
          repeated(`> \`\`\`\n${"> - a\n".repeat(MAX_LIST_ITEMS + 1)}> \`\`\`\n`, 1),
        ),
      ).toBeUndefined()
    })

    it("ends where the quote does, as a line without its marker is no part of it", () => {
      const unclosed = `> \`\`\`sh\n> a\n\n${"- a\n".repeat(MAX_LIST_ITEMS + 1)}`
      expect(tooMuchMarkdownOf(repeated(unclosed, 1))).toEqual({
        of: "listItems",
        at: { line: FIRST + 3 + MAX_LIST_ITEMS, column: 1 },
      })
    })

    it("ends where the quote does, so a quote after it is a new one and counts", () => {
      const unclosed = `> \`\`\`sh\n> a\n\n${"> - a\n".repeat(MAX_LIST_ITEMS + 1)}`
      expect(tooMuchMarkdownOf(repeated(unclosed, 1))).toEqual({
        of: "listItems",
        at: { line: FIRST + 3 + MAX_LIST_ITEMS, column: 3 },
      })
    })

    it("ends only at a closing fence at its own depth: a deeper one is its code", () => {
      // The quote's `> ```` is code in the fence, and `> * a | [b]` stays in it.
      const deeper = `> \`\`\`sh\n> > \`\`\`\n${"> * a | [b]\n".repeat(4_000)}> \`\`\`\n`
      expect(tooMuchMarkdownOf(repeated(deeper, 1))).toBeUndefined()
      // Closed, the lines after it count again.
      const after = `${deeper}${"- a\n".repeat(MAX_LIST_ITEMS + 1)}`
      expect(tooMuchMarkdownOf(repeated(after, 1))?.of).toBe("listItems")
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
      expect(tooMuchMarkdownOf(repeated(`${line}\n`, MAX_LIST_ITEMS))).toBeUndefined()
      expect(tooMuchMarkdownOf(repeated(`${line}\n`, MAX_LIST_ITEMS + 1))?.of).toBe(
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
      expect(tooMuchMarkdownOf(repeated(`${open}\n${past}${close}\n`, 1))).toBeUndefined()
      expect(tooMuchMarkdownOf(repeated(`${open}\n${close}\n${past}`, 1))?.of).toBe("listItems")
    })

    it.each([
      ["a shorter fence", "````", "```"],
      ["a fence of the other character", "```", "~~~"],
      ["a fence with text after it", "```", "``` sh"],
    ])("is not closed by %s", (_what, open, notClose) => {
      expect(tooMuchMarkdownOf(repeated(`${open}\n${notClose}\n${past}`, 1))).toBeUndefined()
    })

    it.each([
      ["backticks with a backtick in the info string, which is code in a line", "```a`b"],
      ["two backticks", "``"],
      ["two tildes", "~~"],
    ])("is not opened by %s", (_what, open) => {
      expect(tooMuchMarkdownOf(repeated(`${open}\n${past}`, 1))?.of).toBe("listItems")
    })
  })

  describe("the marks", () => {
    it.each([["["], ["*"], ["~"], ["|"], ["_"]])(
      "count %s, and name the one past the limit",
      (mark) => {
        expect(tooMuchMarkdownOf(repeated(`${mark}a `, MAX_INLINE_MARKS))).toBeUndefined()
        expect(tooMuchMarkdownOf(repeated(`${mark}a `, MAX_INLINE_MARKS + 1))).toEqual({
          of: "marks",
          // The 3,001st, the first of the three characters of its repeat.
          at: { line: FIRST, column: 3 * MAX_INLINE_MARKS + 1 },
        })
      },
    )

    it("name a mark in a quote by where it is in the line", () => {
      expect(tooMuchMarkdownOf(repeated(`> ${"*a ".repeat(MAX_INLINE_MARKS + 1)}`, 1))).toEqual({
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
      expect(tooMuchMarkdownOf(repeated(text, MAX_INLINE_MARKS + 1))?.of).toBe(
        counts ? "marks" : undefined,
      )
    })
  })

  describe("the quotes and list items a line opens", () => {
    /** What a line holds too much of, after a heading and a blank line. */
    const crowded = (line: string) => tooMuchMarkdownOf(repeated(`${line}\n`, 1))

    it.each([
      ["`>`", ">", 1],
      ["`> `", "> ", 1],
      ["`- `, each a list and its item", "- ", 2],
      ["`1. `, each a list and its item", "1. ", 2],
      ["`* `, each a list and its item", "* ", 2],
    ])(
      "refuses a line of %s nested past the limit, at the one past it",
      (_what, marker, levels) => {
        const most = Math.floor(MAX_NESTING / levels)
        expect(crowded(`${marker.repeat(most)}a`)).toBeUndefined()
        expect(crowded(`${marker.repeat(most + 1)}a`)).toEqual({
          of: "nesting",
          at: { line: FIRST, column: marker.length * most + 1 },
        })
      },
    )

    it("counts a quote and a list item each line opens, in any order", () => {
      // Each `> - ` three levels: 33 of them 99, a quote 100, its list item past the limit.
      expect(crowded(`${"> - ".repeat(33)}>a`)).toBeUndefined()
      expect(crowded(`${"> - ".repeat(34)}a`)).toEqual({
        of: "nesting",
        at: { line: FIRST, column: 4 * 33 + 3 },
      })
      // A line inside quotes, then a list.
      expect(crowded(`${"> ".repeat(MAX_NESTING - 1)}- a`)).toEqual({
        of: "nesting",
        at: { line: FIRST, column: 2 * (MAX_NESTING - 1) + 1 },
      })
    })

    it("refuses a line of 120,000 `>` and of 120,000 `- `, under the 256 KiB a runbook may be", () => {
      expect(crowded(">".repeat(120_000))).toEqual({
        of: "nesting",
        at: { line: FIRST, column: MAX_NESTING + 1 },
      })
      expect(crowded(`${"- ".repeat(120_000)}a`)).toEqual({
        of: "nesting",
        at: { line: FIRST, column: MAX_NESTING + 1 },
      })
    })

    it("counts each list item a line opens as an item", () => {
      expect(tooMuchMarkdownOf(repeated("- - a\n", MAX_LIST_ITEMS / 2))).toBeUndefined()
      expect(tooMuchMarkdownOf(`# Deploy\n\n- a\n${"- - a\n".repeat(MAX_LIST_ITEMS / 2)}`)).toEqual(
        {
          of: "listItems",
          // The second item of the last line.
          at: { line: FIRST + MAX_LIST_ITEMS / 2, column: 3 },
        },
      )
    })

    it.each([
      ["`- - -`", "- - -"],
      ["`* * *`", "* * *"],
      ["`- - -` indented", "   - - -"],
      ["`- - -` in a file of CRLF lines", "- - -\r"],
      ["`-` and spaces past the limit", "- ".repeat(MAX_NESTING)],
    ])("reads %s as a thematic break, with no list item", (_what, line) => {
      expect(tooMuchMarkdownOf(repeated(`${line}\n`, MAX_LIST_ITEMS + 1))).toBeUndefined()
    })

    it.each([
      ["`- * * *`", "- * * *"],
      ["`1. - - -`", "1. - - -"],
      ["`- _ _ _`", "- _ _ _"],
    ])("reads %s as one list item holding a thematic break", (_what, line) => {
      expect(tooMuchMarkdownOf(repeated(`${line}\n`, MAX_LIST_ITEMS))?.of).not.toBe("listItems")
      expect(tooMuchMarkdownOf(repeated(`${line}\n`, MAX_LIST_ITEMS + 1))?.of).toBe("listItems")
    })

    it.each([
      ["`- - a`", "- - a", 2],
      ["`- -`", "- -", 2],
      ["`* * * a`", "* * * a", 3],
      ["`- - - -a`", "- - - -a", 3],
    ])("reads %s as list items, not a thematic break", (_what, line, items) => {
      const lines = Math.floor(MAX_LIST_ITEMS / items)
      expect(tooMuchMarkdownOf(repeated(`${line}\n`, lines))?.of).not.toBe("listItems")
      expect(tooMuchMarkdownOf(repeated(`${line}\n`, lines + 1))?.of).toBe("listItems")
    })

    it("reads a fenced block's lines as code, however many markers they start with", () => {
      expect(
        crowded(`\`\`\`\n${"- ".repeat(MAX_NESTING)}a\n${">".repeat(MAX_NESTING + 1)}\n\`\`\``),
      ).toBeUndefined()
    })
  })
})
