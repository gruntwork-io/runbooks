/**
 * A runbook's markdown as the window walks it: the tree, the parts of it the
 * walk draws, and why a text is not previewed as one. The window's bundle
 * loads this, so it holds no parser.
 */
import { Schema } from "effect"

/**
 * A markdown node: mdast, as JSON. A registered block appears in the tree as
 * `{ type: "block", index, children }`; its children are its markdown
 * children, for a block that takes them.
 */
export interface TreeNode {
  readonly type: string
  readonly children?: ReadonlyArray<TreeNode>
  readonly [field: string]: unknown
}
export const TreeNode: Schema.Codec<TreeNode> = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.String,
    children: Schema.optionalKey(
      Schema.Array(Schema.suspend((): Schema.Codec<TreeNode> => TreeNode)),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

const Text = Schema.optionalKey(Schema.NullOr(Schema.String))
const Flag = Schema.optionalKey(Schema.NullOr(Schema.Boolean))

/**
 * The parts of a tree the window's walk draws (`markdown.tsx` in
 * app-renderer), and what it reads of each: its allowlist, shared with the
 * core so that both read author markdown alike. They are mdast nodes, and
 * the parser's elements and blocks; a part's children are the tree's own.
 * A field's description (`markdownTree`) is built of these only.
 */
export const MarkdownPart = Schema.Union([
  Schema.Struct({
    type: Schema.Literals([
      "root",
      "paragraph",
      "blockquote",
      "emphasis",
      "strong",
      "delete",
      "thematicBreak",
      "break",
      "tableRow",
      "tableCell",
    ]),
  }),
  Schema.Struct({ type: Schema.Literal("heading"), depth: Schema.Literals([1, 2, 3, 4, 5, 6]) }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ordered: Flag,
    start: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    spread: Flag,
  }),
  Schema.Struct({ type: Schema.Literal("listItem"), checked: Flag, spread: Flag }),
  Schema.Struct({ type: Schema.Literals(["text", "inlineCode", "html"]), value: Schema.String }),
  Schema.Struct({ type: Schema.Literal("code"), value: Schema.String, lang: Text }),
  Schema.Struct({ type: Schema.Literal("link"), url: Schema.String, title: Text }),
  Schema.Struct({ type: Schema.Literal("image"), url: Schema.String, alt: Text }),
  Schema.Struct({ type: Schema.Literal("linkReference"), identifier: Schema.String }),
  Schema.Struct({ type: Schema.Literal("imageReference"), identifier: Schema.String, alt: Text }),
  Schema.Struct({
    type: Schema.Literal("definition"),
    identifier: Schema.String,
    url: Schema.String,
    title: Text,
  }),
  Schema.Struct({
    type: Schema.Literals(["footnoteReference", "footnoteDefinition"]),
    identifier: Schema.String,
    label: Text,
  }),
  Schema.Struct({
    type: Schema.Literal("table"),
    align: Schema.optionalKey(
      Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Literals(["left", "right", "center"])))),
    ),
  }),
  Schema.Struct({
    type: Schema.Literals(["mdxJsxFlowElement", "mdxJsxTextElement"]),
    name: Schema.String,
    props: Schema.Record(Schema.String, Schema.Unknown),
  }),
  Schema.Struct({ type: Schema.Literal("block"), index: Schema.Int }),
])
export type MarkdownPart = typeof MarkdownPart.Type

/**
 * Why a text is not previewed (`previewTree`, `PreviewMarkdown`). A closed
 * set; a client branches on it, so each member is one more case there.
 */
export const MarkdownRefusal = Schema.Literals([
  /** It holds more list items, or link, emphasis and table characters, than a runbook may: they take too long to read. */
  "tooMuch",
  /** It nests quotes, lists and other parts deeper than a runbook may. */
  "tooDeep",
  /** What it comes to is larger than the window takes. */
  "tooLarge",
  /**
   * Reading it took longer than a preview waits: some shapes of text take
   * seconds to read, which no count of their parts catches.
   */
  "tooSlow",
])
export type MarkdownRefusal = typeof MarkdownRefusal.Type
