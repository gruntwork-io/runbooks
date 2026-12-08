/**
 * What the engine and a preview's worker (previewParserWorker.ts) say to
 * each other (`nodePreviewParser`). A module of its own, so the worker
 * loads only what it reads with.
 */
import { Schema } from "effect"
import { MarkdownRefusal } from "@runbooks/core/document/tree"

/** What a worker is given, as its `workerData`: the text, and the most characters of tree, as JSON, it gives back. */
export const PreviewRequest = Schema.Struct({ text: Schema.String, mostTreeChars: Schema.Number })
export type PreviewRequest = typeof PreviewRequest.Type

/** What a worker says: that it has the text, then its tree, as JSON, or why there is none. */
export const PreviewReply = Schema.Union([
  Schema.TaggedStruct("Reading", {}),
  /** At most the request's `mostTreeChars` characters. */
  Schema.TaggedStruct("Previewed", { tree: Schema.String }),
  Schema.TaggedStruct("Refused", { reason: MarkdownRefusal, message: Schema.String }),
])
export type PreviewReply = typeof PreviewReply.Type
