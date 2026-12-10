import { Schema } from "effect"

export const ContentHash = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/)).pipe(
  Schema.brand("ContentHash"),
)
export type ContentHash = typeof ContentHash.Type
