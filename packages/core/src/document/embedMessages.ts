export const PAGE_MESSAGE_CHANNEL = "embed:page-message"

export const VIEW_MESSAGE_CHANNEL = "embed:view-message"

export const EMBED_MESSAGE_PREFIX = "runbooks:"

export const MAX_EMBED_MESSAGE_CHARS = 1024 * 1024

export const isEmbedMessage = (data: unknown): data is { readonly type: string } =>
  typeof data === "object" &&
  data !== null &&
  "type" in data &&
  typeof data.type === "string" &&
  data.type.startsWith(EMBED_MESSAGE_PREFIX)
