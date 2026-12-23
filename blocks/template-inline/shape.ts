import { Schema } from "effect"

export const MAX_PREVIEW_CHARS = 262_144

const PreviewText = Schema.String.check(Schema.isMaxLength(MAX_PREVIEW_CHARS))

export const RenderedFile = Schema.Union([
  Schema.TaggedStruct("Rendered", {
    file: Schema.String,
    text: PreviewText,
    cut: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    raw: Schema.optionalKey(PreviewText),
  }),
  Schema.TaggedStruct("Failed", { file: Schema.String, message: PreviewText }),
  Schema.TaggedStruct("TookTooLong", { file: Schema.String }),
  Schema.TaggedStruct("TooLarge", { file: Schema.String }),
])
export type RenderedFile = typeof RenderedFile.Type

export const previewShape = {
  class: "display",
  props: Schema.Struct({ template: Schema.String }),
  viewData: RenderedFile,
} as const

export const fileShape = {
  class: "task",
  props: Schema.Struct({}),
  viewData: RenderedFile,
} as const
