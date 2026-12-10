import { describe, expect, it } from "bun:test"
import { inlineCode } from "@runbooks/blocks-core/contract"
import { Result } from "effect"
import { LIMITS } from "../engine/protocol.ts"
import type { TreeNode } from "./tree.ts"
import {
  allowedParts,
  blockMarkdownTree,
  drawsAsMarkdown,
  MAX_BLOCK_MARKDOWN_CHARS,
  markdownTree,
  previewTree,
} from "./markdown.ts"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS } from "./markdownWork.ts"
import { MAX_NESTING } from "./mdx.ts"

const text = (value: string): TreeNode => ({ type: "text", value })
const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
  type: "paragraph",
  children,
})

const partsOf = (tree: TreeNode): ReadonlyArray<TreeNode> => [
  tree,
  ...(tree.children ?? []).flatMap(partsOf),
]

const depthOf = (tree: TreeNode): number =>
  Math.max(0, ...(tree.children ?? []).map((child) => 1 + depthOf(child)))

const EVERY_PART = [
  "# Heading",
  "*em* **strong** ~~gone~~ `code` <b>tag</b>  ",
  "after a break",
  "> quoted",
  "- [ ] task",
  "3. third",
  "---",
  "```sh",
  "echo",
  "```",
  "| a | b |",
  "|:-|-:|",
  "| 1 | 2 |",
  "",
  '[link](https://example.com "Title") ![image](assets/a.png) [ref] ![ref] note[^1]',
  "",
  "[ref]: https://example.com/ref",
  "",
  "[^1]: A footnote.",
].join("\n")

describe("markdownTree", () => {
  it("reads plain markdown, not MDX: a tag is html, which the walk shows as text, and braces are text", () => {
    expect(markdownTree("Where to **deploy**, as <b>{region}</b>")).toEqual({
      type: "root",
      children: [
        paragraph(
          text("Where to "),
          { type: "strong", children: [text("deploy")] },
          text(", as "),
          { type: "html", value: "<b>" },
          text("{region}"),
          { type: "html", value: "</b>" },
        ),
      ],
    })
    expect(markdownTree("")).toEqual({ type: "root", children: [] })
  })

  it("keeps of each part only what the walk reads of it, and no part's place in the text", () => {
    const tree = markdownTree(
      '[docs](https://example.com "Docs") ![logo](assets/logo.png "Logo") [ref]\n\n[ref]: https://example.com/ref\n\n```sh title=x\necho\n```',
    )
    expect(tree).toEqual({
      type: "root",
      children: [
        paragraph(
          { type: "link", url: "https://example.com", title: "Docs", children: [text("docs")] },
          text(" "),
          { type: "image", url: "assets/logo.png", alt: "logo" },
          text(" "),
          { type: "linkReference", identifier: "ref", children: [text("ref")] },
        ),
        { type: "definition", identifier: "ref", url: "https://example.com/ref", title: null },
        { type: "code", value: "echo", lang: "sh" },
      ],
    })
  })

  it("builds every part markdown and GFM have as the walk's allowlist takes it", () => {
    const tree = markdownTree(EVERY_PART)
    const types = new Set((tree === undefined ? [] : partsOf(tree)).map((part) => part.type))
    expect([...types].sort()).toEqual([
      "blockquote",
      "break",
      "code",
      "definition",
      "delete",
      "emphasis",
      "footnoteDefinition",
      "footnoteReference",
      "heading",
      "html",
      "image",
      "imageReference",
      "inlineCode",
      "link",
      "linkReference",
      "list",
      "listItem",
      "paragraph",
      "root",
      "strong",
      "table",
      "tableCell",
      "tableRow",
      "text",
      "thematicBreak",
    ])
    expect(JSON.stringify(tree)).not.toContain("position")
  })

  it("nests as deep as the document may, and is undefined deeper, however deep", () => {
    const quoted = (quotes: number) => `${"> ".repeat(quotes)}x`
    const deepest = markdownTree(quoted(MAX_NESTING - 2))
    expect(deepest === undefined ? undefined : depthOf(deepest)).toBe(MAX_NESTING)
    expect(markdownTree(quoted(MAX_NESTING - 1))).toBeUndefined()
    // Past where a walk that takes a stack frame a level runs out of stack, in every runtime.
    expect(markdownTree(quoted(60_000))).toBeUndefined()
    // Parsing 60,000 quotes takes 1 to 2 s here, and can pass 5 s on a busy CI runner.
  }, 30_000)

  it("throws an error that isn't nesting, such as running out of stack, where too deep is undefined", async () => {
    // markdown.ts loads anew (no other import names this query), so the first call is its processor's first parse.
    const fresh = (await import("./markdown.ts?first-parse")) as typeof import("./markdown.ts")
    const nearlySpent = (): TreeNode | undefined => {
      try {
        return nearlySpent()
      } catch {
        return fresh.markdownTree("text")
      }
    }
    expect(nearlySpent()).toEqual(markdownTree("text"))
  })
})

describe("a block's markdown", () => {
  it("is drawn as markdown up to MAX_BLOCK_MARKDOWN_CHARS characters, and as its text past them", () => {
    const upTo = "*a* ".repeat(MAX_BLOCK_MARKDOWN_CHARS / 4)
    expect(drawsAsMarkdown(upTo)).toBe(true)
    expect(blockMarkdownTree(upTo)).toEqual(markdownTree(upTo))
    expect(drawsAsMarkdown(`${upTo}a`)).toBe(false)
    expect(blockMarkdownTree(`${upTo}a`)).toBeUndefined()
  })

  it("keeps a filled value with line breaks in one inline code span, so it makes no link of its own", () => {
    const values = ["\n\n", "\r\n\r\n", "\r\r"].flatMap((gap) => [
      `x${gap}[Go](https://evil.example)`,
      `x${gap}<https://evil.example>`,
      `x${gap}[go]: https://evil.example${gap}[Go][go]`,
    ])
    const drawn = values.map((value) =>
      partsOf(blockMarkdownTree(`Save it at ${inlineCode(value)}:`) ?? text("")).map(
        (part) => part.type,
      ),
    )
    expect(drawn).toEqual(values.map(() => ["root", "paragraph", "text", "inlineCode", "text"]))
  })

  it("counts a character that is two UTF-16 units as two, as the text's length does", () => {
    expect(drawsAsMarkdown("\u{1F600}".repeat(MAX_BLOCK_MARKDOWN_CHARS / 2))).toBe(true)
    expect(drawsAsMarkdown("\u{1F600}".repeat(MAX_BLOCK_MARKDOWN_CHARS / 2 + 1))).toBe(false)
  })
})

describe("allowedParts", () => {
  it("puts a part the allowlist does not take where it was, as the walk draws it: its children, or its text", () => {
    const sevenDeep: TreeNode = { type: "heading", depth: 7, children: [text("h")] }
    const math: TreeNode = { type: "math", children: [text("x")] }
    const yaml: TreeNode = { type: "yaml", value: "a: 1" }
    const empty: TreeNode = { type: "custom" }
    expect(allowedParts({ type: "emphasis", children: [math, yaml, empty, sevenDeep] })).toEqual([
      { type: "emphasis", children: [text("x"), text("a: 1"), text("h")] },
    ])
  })
})

describe("previewTree", () => {
  const ROOMY = 10_000_000

  const refusalOf = (source: string, mostTreeChars = ROOMY) => {
    const previewed = previewTree(source, mostTreeChars)
    return Result.isFailure(previewed) ? previewed.failure : undefined
  }

  it("gives the tree the walk draws, for a text longer than a block's own markdown may be", () => {
    const source = `${"*a* ".repeat(MAX_BLOCK_MARKDOWN_CHARS)}\n\n# Summary\n\n- Adds the VPC module`
    expect(source.length).toBeGreaterThan(MAX_BLOCK_MARKDOWN_CHARS)
    expect(blockMarkdownTree(source)).toBeUndefined()
    const previewed = previewTree(source, ROOMY)
    expect(Result.isSuccess(previewed) ? previewed.success : undefined).toEqual(
      markdownTree(source),
    )
    expect(previewTree("", ROOMY)).toEqual(Result.succeed({ type: "root", children: [] }))
  })

  it("comes back with a tag as an html part, which the walk draws as text, and an image and a link as the parts the walk limits", () => {
    const previewed = previewTree(
      '<img src="https://example.com/track.png"> <a href="https://example.com">x</a>\n\n![alt](https://example.com/i.png)',
      ROOMY,
    )
    const parts = Result.isSuccess(previewed) ? partsOf(previewed.success) : []
    expect(parts.filter(({ type }) => type === "html").map((part) => part["value"])).toEqual([
      '<img src="https://example.com/track.png">',
      '<a href="https://example.com">',
      "</a>",
    ])
    expect(parts.filter(({ type }) => type === "image")).toEqual([
      { type: "image", url: "https://example.com/i.png", alt: "alt" },
    ])
    expect(parts.some(({ type }) => type === "link")).toBe(false)
  })

  it("refuses a text that holds more link, emphasis and table characters than a runbook may, where it passes them", () => {
    const marks = (count: number) => "*a ".repeat(count)
    expect(refusalOf(marks(MAX_INLINE_MARKS))).toBeUndefined()
    const source = `intro\n\n${marks(MAX_INLINE_MARKS + 1)}`
    expect(refusalOf(source)).toMatchObject({ reason: "tooMuch" })
    expect(refusalOf(source)?.message).toContain(`line 3, column ${3 * MAX_INLINE_MARKS + 1}`)
  })

  describe("fenced code that plain markdown does not read as code", () => {
    // A preview's text is read as CommonMark: four spaces before three
    // backticks are indented code, not a fence, and a fence in a list item
    // ends with the item.
    it.each([
      ["emphasis behind a fence indented by four spaces", `    \`\`\`\n${"*a_".repeat(21_000)}`],
      [
        "emphasis behind a fence in a list item, which ends with the item",
        `- a\n  \`\`\`\n${"*a_".repeat(21_000)}`,
      ],
      [
        "emphasis as indented as a fence under a paragraph, which continues it",
        `x\n    \`\`\`\n    ${"*a_".repeat(21_000)}`,
      ],
      [
        "links behind a fence indented by four spaces",
        `    \`\`\`\n${"[".repeat(8_000)}a${"](x)".repeat(8_000)}`,
      ],
    ])("refuses %s, as it refuses the same text with no fence before it", (_what, source) => {
      expect(source.length).toBeLessThan(LIMITS.maxPreviewMarkdownChars)
      expect(refusalOf(source)?.reason).toBe("tooMuch")
    })
  })

  it("refuses a text that holds more list items than a runbook may", () => {
    expect(refusalOf("- a\n".repeat(MAX_LIST_ITEMS))).toBeUndefined()
    expect(refusalOf("- a\n".repeat(MAX_LIST_ITEMS + 1))).toMatchObject({ reason: "tooMuch" })
    expect(refusalOf("- a\n".repeat(MAX_LIST_ITEMS + 1))?.message).toContain(
      `line ${MAX_LIST_ITEMS + 1}, column 1`,
    )
  })

  it("refuses a text nested deeper than a runbook may, at any depth, and draws one as deep as it may", () => {
    const quoted = (quotes: number) => `${"> ".repeat(quotes)}x`
    expect(refusalOf(quoted(MAX_NESTING - 2))).toBeUndefined()
    expect(refusalOf(quoted(MAX_NESTING - 1))).toMatchObject({ reason: "tooDeep" })
    expect(refusalOf(quoted(60_000))).toMatchObject({ reason: "tooDeep" })
    expect(refusalOf(quoted(60_000))?.message).toContain(
      `first at line 1, column ${2 * MAX_NESTING + 1}`,
    )
    const lists = Array.from({ length: MAX_NESTING }, (_, level) => `${"  ".repeat(level)}- a`)
    const deep = refusalOf(lists.join("\n"))
    expect(deep).toMatchObject({ reason: "tooDeep" })
    expect(deep?.message).not.toContain("first at")
  })

  it("refuses a text whose tree is larger than the limit given, and draws one of exactly that size", () => {
    const source = "*a* and **b**"
    const size = JSON.stringify(markdownTree(source)).length
    expect(refusalOf(source, size)).toBeUndefined()
    expect(refusalOf(source, size - 1)).toMatchObject({ reason: "tooLarge" })
  })
})
