import { Schema } from "effect"
import { MarkdownRefusal } from "@runbooks/core/document/tree"

export const PreviewRequest = Schema.Struct({ text: Schema.String, mostTreeChars: Schema.Number })
export type PreviewRequest = typeof PreviewRequest.Type

export const PreviewReply = Schema.Union([
  Schema.TaggedStruct("Reading", {}),
  Schema.TaggedStruct("Previewed", { tree: Schema.String }),
  Schema.TaggedStruct("Refused", { reason: MarkdownRefusal, message: Schema.String }),
])
export type PreviewReply = typeof PreviewReply.Type
