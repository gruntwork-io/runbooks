import { describe, expect, it, spyOn } from "bun:test"
import * as expressionWork from "./expressionWork.ts"
import { attributeValue, type MdxNode, parseMdx as parseWhole, splitFrontMatter } from "./mdx.ts"

/** mdx.ts loaded anew: no other import names this query, so its next parse is its processor's first. */
const freshMdx = async () => (await import("./mdx.ts?first-parse")) as typeof import("./mdx.ts")

const typesIn = (tree: MdxNode): ReadonlyArray<string> => [
  tree.type,
  ...(tree.children ?? []).flatMap((child) => typesIn(child as MdxNode)),
]

describe("parseMdx", () => {
  it("reads MDX and GFM, and refuses nesting too deep, after its first parse ran out of stack", async () => {
    const { parseMdx, MAX_NESTING } = await freshMdx()
    const firstRead = (): void => {
      try {
        firstRead()
      } catch (error) {
        if (!("tree" in parseMdx("# A\n"))) throw error
      }
    }
    expect(firstRead).not.toThrow()
    const later = parseMdx('<Note id="a" />\n\nsee www.x.y\n')
    expect("tree" in later ? typesIn(later.tree) : later).toEqual(
      expect.arrayContaining(["mdxJsxFlowElement", "link"]),
    )
    expect("tooDeep" in parseMdx(`${"> ".repeat(MAX_NESTING)}x\n`)).toBe(true)
  })

  it("writes each hidden character in the text of an error that isn't the parser's own as its code point", async () => {
    const { parseMdx } = await freshMdx()
    const unreadable = {
      toString: () => {
        throw new Error("source \u202Eheld")
      },
    }
    expect(parseMdx(unreadable as unknown as string)).toEqual({
      problem: { reason: "Error: source [U+202E]held", at: { line: 1, column: 1 } },
    })
  })
})

describe("parseMdx of a <details> that opens with its <summary> on one line", () => {
  const DETAILS = "<details><summary>A</summary>\n\nx\n\n</details>\n"
  const AT_TEXT = "<details><summary>b</summary>"

  const parsesOf = (source: string) => {
    const reader = spyOn(expressionWork, "expressionReader")
    try {
      const result = parseWhole(source)
      return { result, parses: reader.mock.calls.length }
    } finally {
      reader.mockRestore()
    }
  }

  const treeOf = (source: string): MdxNode => {
    const { result } = parsesOf(source)
    if (!("tree" in result)) throw new Error(JSON.stringify(result))
    return result.tree
  }

  const detailsOf = (tree: MdxNode) =>
    (tree.children ?? [])
      .filter((node) => node.name === "details")
      .map((node) => ({
        at: [node.position?.start.line, node.position?.start.column],
        summaryAt: [
          node.children?.[0]?.position?.start.line,
          node.children?.[0]?.position?.start.column,
        ],
        summary: node.children?.[0]?.children?.[0]?.name,
        content: node.children?.[1]?.children?.[0]?.value,
      }))

  it("opens, with each node at the line and column it has in the source", () => {
    expect(detailsOf(treeOf(DETAILS))).toEqual([
      { at: [1, 1], summaryAt: [1, 10], summary: "summary", content: "x" },
    ])
  })

  it("opens with text after the summary on its line, in the paragraph that holds the summary", () => {
    const tree = treeOf("<details><summary>A</summary> after\n\nx\n\n</details>\n")
    const [lead] = tree.children?.[0]?.children ?? []
    expect(lead?.children?.map((part) => part.name ?? part.value)).toEqual(["summary", " after"])
    expect(detailsOf(tree)).toEqual([
      { at: [1, 1], summaryAt: [1, 10], summary: "summary", content: "x" },
    ])
  })

  it("opens one written after other text, and a second and a third after it, each where it is written", () => {
    const tree = treeOf(
      `intro\n\n${DETAILS}\n<details><summary>B</summary>\n\ny\n\n</details>\n\n<details open><summary>C</summary>\n\nz\n\n</details>\n`,
    )
    expect(
      detailsOf(tree).map(({ at, summaryAt, content }) => ({ at, summaryAt, content })),
    ).toEqual([
      { at: [3, 1], summaryAt: [3, 10], content: "x" },
      { at: [9, 1], summaryAt: [9, 10], content: "y" },
      { at: [15, 1], summaryAt: [15, 15], content: "z" },
    ])
    const open = (tree.children ?? []).at(-1)?.attributes?.[0]
    expect([open?.name, open?.position?.start.line, open?.position?.start.column]).toEqual([
      "open",
      15,
      10,
    ])
  })

  it("opens when the lines end in CRLF", () => {
    const crlf = `${DETAILS}\nafter\n\n${DETAILS}`.replaceAll("\n", "\r\n")
    const tree = treeOf(crlf)
    expect(
      detailsOf(tree).map(({ at, summaryAt, content }) => ({ at, summaryAt, content })),
    ).toEqual([
      { at: [1, 1], summaryAt: [1, 10], content: "x" },
      { at: [9, 1], summaryAt: [9, 10], content: "x" },
    ])
  })

  it("leaves a line that closes its own <details> as written", () => {
    const { result, parses } = parsesOf(`<details><summary>A</summary>x</details>\n\n${DETAILS}`)
    if (!("tree" in result)) throw new Error(JSON.stringify(result))
    const [closed] = result.tree.children ?? []
    expect(closed?.type).toBe("paragraph")
    expect(closed?.children?.map((part) => part.name)).toEqual(["details"])
    expect(detailsOf(result.tree)).toHaveLength(1)
    expect(parses).toBe(3)
  })

  it("leaves a line in a code fence as written", () => {
    const fenced = `\`\`\`mdx\n<details><summary>A</summary>\n\`\`\`\n\n${DETAILS}`
    const { value } = treeOf(fenced).children?.[0] ?? {}
    expect(value).toBe("<details><summary>A</summary>")
    expect(detailsOf(treeOf(fenced))).toEqual([
      { at: [5, 1], summaryAt: [5, 10], summary: "summary", content: "x" },
    ])
  })

  describe("keeps a line whose break would fall in the text of", () => {
    const later = (written: string) => `${written}\n\n${DETAILS}`

    for (const [what, written, type, text] of [
      ["an expression", `{\`a\n${AT_TEXT}\`}`, "mdxFlowExpression", `\`a\n${AT_TEXT}\``],
      [
        "an expression in an attribute",
        `<Note a={\`x\n${AT_TEXT}\`} />`,
        "mdxJsxAttribute",
        `\`x
${AT_TEXT}\``,
      ],
      [
        "an expression that spreads attributes",
        `<Note {...{a: \`x\n${AT_TEXT}\`}} />`,
        "mdxJsxExpressionAttribute",
        `...{a: \`x\n${AT_TEXT}\`}`,
      ],
      [
        "an export",
        `export const a = \`\n${AT_TEXT}\n\``,
        "mdxjsEsm",
        `export const a = \`\n${AT_TEXT}\n\``,
      ],
    ] as const) {
      it(`${what}, with the break left out in a third parse`, () => {
        const { result, parses } = parsesOf(later(written))
        if (!("tree" in result)) throw new Error(JSON.stringify(result))
        const [first, details] = result.tree.children ?? []
        const holder = first?.type === "mdxJsxFlowElement" ? first.attributes?.[0] : first
        expect(holder?.type).toBe(type)
        const held = typeof holder?.value === "object" ? holder.value?.value : holder?.value
        expect(held).toBe(text)
        expect(details?.position?.start.line).toBe(written.split("\n").length + 2)
        expect(detailsOf(result.tree)).toHaveLength(1)
        expect(parses).toBe(3)
      })
    }
  })

  it("takes three parses to open a line it may split, and one where no line is a candidate", () => {
    const many = Array.from({ length: 8 }, () => DETAILS).join("\n")
    expect(parsesOf("# A\n").parses).toBe(1)
    expect(parsesOf("<details>\n\nx\n").parses).toBe(1)
    expect(parsesOf(DETAILS).parses).toBe(3)
    expect(parsesOf(many).parses).toBe(3)
    expect(parsesOf(`{\`a\n<details><summary>b</summary>\`}\n\n${many}`).parses).toBe(3)
  })

  it("reports a later syntax error at its own line, with the span it names in the source's lines", () => {
    const source = `${DETAILS}\nfine\n\n<Note title="x">\n\ntext\n`
    const { result, parses } = parsesOf(source)
    expect(result).toEqual({
      problem: {
        reason: expect.stringContaining("Expected a closing tag for `<Note>` (9:1-9:17)"),
        at: { line: 9, column: 1 },
      },
    })
    expect(parses).toBe(3)
  })

  it("keeps a one-line details opening inside inline code whole, and opens the one after it", () => {
    const tree = treeOf(`text \`a\n${AT_TEXT} c\`\n\n${DETAILS}`)
    const [paragraph] = tree.children ?? []
    expect(paragraph?.children?.map((part) => [part.type, part.value])).toEqual([
      ["text", "text "],
      ["inlineCode", `a\n${AT_TEXT} c`],
    ])
    expect(paragraph?.children?.[1]?.position?.end.line).toBe(2)
    expect(detailsOf(tree)).toEqual([
      { at: [4, 1], summaryAt: [4, 10], summary: "summary", content: "x" },
    ])
  })

  it("keeps a tag's attributes whole when a later one holds the line, in a tag of several lines", () => {
    for (const [tag, second] of [
      [`<Note a="x"\n  title="y\n${AT_TEXT}" />`, "title"],
      [`<Note\n  a="x"\n  b={\`y\n${AT_TEXT}\`}\n/>`, "b"],
    ] as const) {
      const tree = treeOf(`${tag}\n\n${DETAILS}`)
      const [note, details] = tree.children ?? []
      expect(note?.attributes?.map((attribute) => attribute.name)).toEqual(["a", second])
      expect(JSON.stringify(note?.attributes)).toContain(`y\\n${AT_TEXT}`)
      expect(details?.position?.start.line).toBe(tag.split("\n").length + 2)
      expect(detailsOf(tree)).toHaveLength(1)
    }
  })

  describe("names a real unclosed <details> at its own line, though the line before it opens a one-line details inside", () => {
    const REAL = "\n\n<details>\n\nreal\n"
    for (const [what, written] of [
      ["an expression that spreads attributes", `<Note {...{a: \`x\n${AT_TEXT}\`}} />`],
      ["an export", `export const s = \`\n${AT_TEXT}\n\``],
      ["a quoted attribute of several lines", `<Note title="x\n${AT_TEXT}" />`],
      ["an expression", `{\`a\n${AT_TEXT}\`}`],
    ] as const)
      it(what, () => {
        const { result } = parsesOf(written + REAL)
        expect(result).toEqual({
          problem: {
            reason: expect.stringContaining("Expected a closing tag for `<details>`"),
            at: { line: written.split("\n").length + 2, column: 1 },
          },
        })
      })
  })

  it("names a real unclosed <details> at its own line when a one-line details inside code follows it, or a one-line details that opens", () => {
    for (const rest of [`text \`a\n${AT_TEXT} c\`\n`, `${DETAILS}\ntext \`a\n${AT_TEXT} c\`\n`]) {
      const { result } = parsesOf(`<details>\n\nreal\n\n${rest}`)
      expect(result).toEqual({
        problem: {
          reason: expect.stringContaining("Expected a closing tag for `<details>` (1:1-1:10)"),
          at: { line: 1, column: 1 },
        },
      })
    }
  })

  it("reports an error in a later expression at its line after the lines split above it", () => {
    const two = `${DETAILS}\n<details><summary>B</summary> t\n\ny\n\n</details>\n\n{1 +}\n`
    const { result } = parsesOf(two)
    expect("problem" in result ? result.problem.at : result).toEqual({ line: 13, column: 5 })
  })

  it("reports the first parse's problem when reading where its text is throws, with no third parse", () => {
    const real = expressionWork.expressionReader
    let readers = 0
    const reader = spyOn(expressionWork, "expressionReader").mockImplementation((nesting) => {
      readers += 1
      if (readers > 1) throw new Error("the read of its text failed")
      return real(nesting)
    })
    try {
      expect(parseWhole(DETAILS)).toEqual({
        problem: {
          reason: expect.stringContaining("Expected a closing tag for `<details>` (1:1-1:10)"),
          at: { line: 1, column: 1 },
        },
      })
      expect(readers).toBe(2)
    } finally {
      reader.mockRestore()
    }
  })

  it("reports a <details> left open as MDX does at its own line, with no summary after it to split", () => {
    const { result, parses } = parsesOf("<details>\n\nx\n")
    expect(result).toEqual({
      problem: {
        reason: expect.stringContaining("Expected a closing tag for `<details>` (1:1-1:10)"),
        at: { line: 1, column: 1 },
      },
    })
    expect(parses).toBe(1)
  })
})

describe("attributeValue", () => {
  it("reads a line break in a plain attribute as \\n, whatever line endings the file has", () => {
    const source = '<Note text="one\ntwo" />'
    for (const each of [source, source.replace("\n", "\r\n")]) {
      const read = parseWhole(each)
      if (!("tree" in read)) throw new Error(JSON.stringify(read))
      const [toy] = read.tree.children ?? []
      expect(attributeValue(toy?.attributes?.[0]?.value)).toBe("one\ntwo")
    }
  })
})

describe("splitFrontMatter", () => {
  it("reads the front matter after a byte order mark, and keeps each later line's number", () => {
    expect(splitFrontMatter("\uFEFF---\ntitle: Deploy\n---\ntext\n")).toEqual({
      yaml: "title: Deploy",
      body: "\n\n\ntext\n",
    })
  })
})
