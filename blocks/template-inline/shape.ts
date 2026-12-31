import { Schema } from "effect"
import { ViewFailed } from "@runbooks/blocks-core/contract"

export const MAX_PREVIEW_CHARS = 262_144

const withinPreview = Schema.isMaxLength(MAX_PREVIEW_CHARS)
const PreviewText = Schema.String.check(withinPreview)

export const RenderedFile = Schema.Union([
  Schema.TaggedStruct("Rendered", {
    file: Schema.String,
    text: PreviewText,
    cut: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    raw: Schema.optionalKey(PreviewText),
  }),
  Schema.Struct({
    ...ViewFailed.fields,
    file: Schema.String,
    message: ViewFailed.fields.message.check(withinPreview),
  }),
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
