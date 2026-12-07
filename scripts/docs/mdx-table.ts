/**
 * A generated props table as the docs site's MDX parser reads it
 * (remark-mdx with remark-gfm), for the tests to hold the markdown to: a
 * description MDX reads as an expression or a tag would break the page.
 */
import remarkGfm from "remark-gfm"
import remarkMdx from "remark-mdx"
import remarkParse from "remark-parse"
import { unified } from "unified"

interface Node {
  readonly type: string
  readonly value?: string
  readonly children?: ReadonlyArray<Node>
}

/** The parsed table. */
export interface ParsedTable {
  /** The type of the markdown's first node and its last: the markers are MDX expressions. */
  readonly first: string
  readonly last: string
  /** Each row's cells' text, the header first. */
  readonly rows: ReadonlyArray<ReadonlyArray<string>>
  /** The MDX nodes in the table's cells (an expression, a JSX tag): none in a table that is text. */
  readonly mdx: ReadonlyArray<string>
}

/** `markdown` parsed as the docs site parses a page. Throws where MDX can't parse it, as an expression acorn refuses. */
export function parsedTable(markdown: string): ParsedTable {
  const tree = unified().use(remarkParse).use(remarkMdx).use(remarkGfm).parse(markdown) as Node
  const text = (node: Node): string =>
    node.value ?? (node.children ?? []).map((child) => text(child)).join("")
  const mdxIn = (node: Node): ReadonlyArray<string> => [
    ...(node.type.startsWith("mdx") ? [node.type] : []),
    ...(node.children ?? []).flatMap(mdxIn),
  ]
  const nodes = tree.children ?? []
  const table = nodes.find((node) => node.type === "table")
  return {
    first: nodes[0]?.type ?? "",
    last: nodes.at(-1)?.type ?? "",
    rows: (table?.children ?? []).map((row) => (row.children ?? []).map(text)),
    mdx: table === undefined ? [] : mdxIn(table),
  }
}
