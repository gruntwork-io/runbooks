/**
 * A JSON text that is a list, read a few thousand items at a time. A run
 * report is a list of as many entries as a stack has units, and some 35
 * bytes each: a 60 MiB one parsed whole is nearly 2 million objects at once,
 * and some 250 MB of garbage once each is read. Cut into chunks of the
 * list's own text, and parsed as each is asked for, it is never more than
 * one chunk of them.
 */

const QUOTE = 0x22
const BACKSLASH = 0x5c
const COMMA = 0x2c
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d

/** The characters JSON allows between its tokens. */
const isSpace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d

/** The most characters of a list's text a chunk holds past its first item: about 1,800 entries of a report. */
const CHUNK_CHARS = 65_536

/** A list's items, or that the text isn't JSON. */
export type JsonList =
  | {
      readonly _tag: "Items"
      /** The items, parsed a chunk at a time as they are read, so a chunk that isn't JSON throws as it is reached. */
      readonly items: () => Iterable<unknown>
    }
  | { readonly _tag: "Invalid" }

/**
 * `text` as a list, or undefined when it isn't one (it doesn't start with
 * `[`): its text is cut into chunks at the commas between items, as far
 * apart as `chunkChars` allows, without parsing it. It gives Invalid for a
 * list that isn't one by its brackets, an empty item or what follows its
 * end; and where a chunk is not JSON, its items throw as it is reached.
 * Each chunk's text is a run of the list's items and their commas, so a list
 * whose chunks parse is a list JSON.parse accepts.
 */
export function jsonListOf(text: string, chunkChars = CHUNK_CHARS): JsonList | undefined {
  let i = 0
  while (i < text.length && isSpace(text.charCodeAt(i))) i++
  if (text.charCodeAt(i) !== OPEN_BRACKET) return undefined
  const invalid: JsonList = { _tag: "Invalid" }
  /** Where each chunk starts and ends in `text`, as start, end, start, end. */
  const chunks: number[] = []
  let depth = 0
  let chunkStart = ++i
  /** Whether the item being read has a character of its own. */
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
        // The list ends here, if it ends with a bracket, after an item, and with nothing after it.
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

/** The items of the chunks of `text` at `chunks`, each parsed as it is reached. */
function* chunkItems(text: string, chunks: ReadonlyArray<number>): Iterable<unknown> {
  for (let c = 0; c < chunks.length; c += 2) {
    const items: unknown = JSON.parse(`[${text.slice(chunks[c], chunks[c + 1])}]`)
    if (Array.isArray(items)) yield* items
  }
}
