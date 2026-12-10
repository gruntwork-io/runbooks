/** MAX_JSON_CONTAINERS is a third over the 3 million a READ_LIMITS.fileBytes file holds at most. */

const MAX_JSON_DEPTH = 100

const MAX_JSON_CONTAINERS = 4_000_000

const COUNT = new Intl.NumberFormat("en-US")

export const TOO_DEEP = `The plan file nests deeper than ${MAX_JSON_DEPTH} levels, more than Runbooks reads.`

const TOO_MANY = `The plan file holds more than ${COUNT.format(MAX_JSON_CONTAINERS)} objects and lists, too many for Runbooks to read safely.`

const QUOTE = 0x22
const BACKSLASH = 0x5c
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d

export function unreadablePlanText(text: string): string | undefined {
  let depth = 0
  let containers = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === QUOTE) {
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
