/**
 * What a plan file's JSON may hold, checked in its text before it is
 * parsed. A file's bytes bound neither what `JSON.parse` allocates nor how
 * far the summarizer recurses: a 63 MiB file of `[{},{},...]` parses to
 * 2.6 GB under node, and one of `[[[[...` to 5.2 GB.
 *
 * The numbers come from real plans. The 44 plan folders the window's tests
 * draw (testdata/test-fixtures/plan-view) nest at most 9 levels. So do the
 * plans OpenTofu 1.13.9 wrote for 3,000 resources of 60 attributes (8
 * levels) and for 300 resources of nested maps and lists (9), so 100 is
 * more than ten times what they need. Those plans hold 4.6 to 46 objects
 * and lists to a KiB of JSON, so a file at the largest size Runbooks reads
 * (64 MiB, planDir.ts) holds 3 million at most, and 4 million leaves a
 * third over. A parse of 4 million costs about 600 MiB, where one of the 22
 * million a 63 MiB file can hold costs 2.6 GB.
 */

/** The most levels a plan file's JSON may nest. */
const MAX_JSON_DEPTH = 100

/** The most objects and lists a plan file's JSON may hold, nested or not. */
const MAX_JSON_CONTAINERS = 4_000_000

const COUNT = new Intl.NumberFormat("en-US")

/** A plan file nests deeper than `MAX_JSON_DEPTH`, as a unit's error says it. */
export const TOO_DEEP = `The plan file nests deeper than ${MAX_JSON_DEPTH} levels, more than Runbooks reads.`

const TOO_MANY = `The plan file holds more than ${COUNT.format(MAX_JSON_CONTAINERS)} objects and lists, too many for Runbooks to read safely.`

const QUOTE = 0x22
const BACKSLASH = 0x5c
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d

/**
 * Why `text` is too large to parse, as the unit's error says it, or
 * undefined when it is within `MAX_JSON_DEPTH` and `MAX_JSON_CONTAINERS`.
 * One pass over the text, which counts each `{` and `[` outside a string
 * and stops at the first bound it passes: the text need not be valid JSON.
 */
export function unreadablePlanText(text: string): string | undefined {
  let depth = 0
  let containers = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === QUOTE) {
      // A string: nothing in it counts, and a backslash escapes the character after it.
      for (i++; i < text.length; i++) {
        const inside = text.charCodeAt(i)
        if (inside === BACKSLASH) i++
        else if (inside === QUOTE) break
      }
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      if (++containers > MAX_JSON_CONTAINERS) return TOO_MANY
      if (++depth > MAX_JSON_DEPTH) return TOO_DEEP
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth--
    }
  }
  return undefined
}

/**
 * Whether `value`, JSON as `JSON.parse` gives it, nests deeper than
 * `MAX_JSON_DEPTH`: the same bound, on a value. It walks without
 * recursing, holding one level's iterator at a time.
 */
export function nestsTooDeeply(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  const open = [Object.values(value)[Symbol.iterator]()]
  for (let level = open.at(-1); level !== undefined; level = open.at(-1)) {
    const next = level.next()
    if (next.done === true) {
      open.pop()
    } else if (typeof next.value === "object" && next.value !== null) {
      if (open.length >= MAX_JSON_DEPTH) return true
      open.push(Object.values(next.value)[Symbol.iterator]())
    }
  }
  return false
}
