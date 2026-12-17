import { Schema } from "effect"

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

export const TickKey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/)).pipe(
  Schema.brand("TickKey"),
)
export type TickKey = typeof TickKey.Type

const Text = Schema.optionalKey(Schema.NullOr(Schema.String))
const Flag = Schema.optionalKey(Schema.NullOr(Schema.Boolean))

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
  Schema.Struct({
    type: Schema.Literal("listItem"),
    checked: Flag,
    spread: Flag,
    tick: Schema.optionalKey(TickKey),
  }),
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

export const MarkdownRefusal = Schema.Literals(["tooMuch", "tooDeep", "tooLarge", "tooSlow"])
export type MarkdownRefusal = typeof MarkdownRefusal.Type
