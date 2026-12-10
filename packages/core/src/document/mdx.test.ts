import { describe, expect, it } from "bun:test"
import type { MdxNode } from "./mdx.ts"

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
