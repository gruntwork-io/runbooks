import remarkGfm from "remark-gfm"
import remarkMdx from "remark-mdx"
import remarkParse from "remark-parse"
import { unified } from "unified"

interface Node {
  readonly type: string
  readonly value?: string
  readonly children?: ReadonlyArray<Node>
}

export interface ParsedTable {
  readonly first: string
  readonly last: string
  readonly rows: ReadonlyArray<ReadonlyArray<string>>
  readonly mdx: ReadonlyArray<string>
}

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
