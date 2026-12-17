const QUOTE = 0x22
const BACKSLASH = 0x5c
const COMMA = 0x2c
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d

const isSpace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d

const CHUNK_CHARS = 65_536

export type JsonList =
  | {
      readonly _tag: "Items"
      readonly items: () => Iterable<unknown>
    }
  | { readonly _tag: "Invalid" }

export function jsonListOf(text: string, chunkChars = CHUNK_CHARS): JsonList | undefined {
  let i = 0
  while (i < text.length && isSpace(text.charCodeAt(i))) i++
  if (text.charCodeAt(i) !== OPEN_BRACKET) return undefined
  const invalid: JsonList = { _tag: "Invalid" }
  const chunks: number[] = []
  let depth = 0
  let chunkStart = ++i
  let hasItem = false
  let commas = 0
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === QUOTE) {
      hasItem = true
      for (i++; i < text.length; i++) {
        const inside = text.charCodeAt(i)
        if (inside === BACKSLASH) i++
        else if (inside === QUOTE) break
      }
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      hasItem = true
      depth++
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      if (depth > 0) {
        depth--
      } else {
        if (code !== CLOSE_BRACKET || (commas > 0 && !hasItem)) return invalid
        if (hasItem) chunks.push(chunkStart, i)
        for (let rest = i + 1; rest < text.length; rest++)
          if (!isSpace(text.charCodeAt(rest))) return invalid
        return {
          _tag: "Items",
          items: () => chunkItems(text, chunks),
        }
      }
    } else if (code === COMMA && depth === 0) {
      if (!hasItem) return invalid
      hasItem = false
      commas++
      if (i - chunkStart >= chunkChars) {
        chunks.push(chunkStart, i)
        chunkStart = i + 1
      }
    } else if (!isSpace(code)) {
      hasItem = true
    }
  }
  return invalid
}

function* chunkItems(text: string, chunks: ReadonlyArray<number>): Iterable<unknown> {
  for (let c = 0; c < chunks.length; c += 2) {
    const items: unknown = JSON.parse(`[${text.slice(chunks[c], chunks[c + 1])}]`)
    if (Array.isArray(items)) yield* items
  }
}
