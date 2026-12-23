/** Follows Rust 1.100's escape_debug, the plugins' toolchain, with the runtime's Unicode tables. */

const NAMED: { readonly [char: string]: string } = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\0": "\\0",
  '"': '\\"',
  "\\": "\\\\",
}

const WRITTEN_AS_CODE_POINT =
  /[\p{Cc}\p{Cs}\p{Co}\p{Cn}\p{Cf}\p{White_Space}\p{Grapheme_Extend}\p{Default_Ignorable_Code_Point}]/u

const escapedChar = (char: string): string => {
  const named = NAMED[char]
  if (named !== undefined) return named
  const code = char.codePointAt(0) ?? 0
  // U+FF9E and U+FF9F are Grapheme_Extend, yet Rust prints them as they are.
  if ((code >= 0x20 && code <= 0x7e) || code === 0xff9e || code === 0xff9f) return char
  return WRITTEN_AS_CODE_POINT.test(char) ? `\\u{${code.toString(16)}}` : char
}

export const debugQuoted = (text: string): string => `"${Array.from(text, escapedChar).join("")}"`

export const quotedWithin = (text: string, max: number): string => {
  const escaped = Array.from(Array.from(text, escapedChar).join(""))
  return `"${escaped.slice(0, max).join("")}${escaped.length > max ? "…" : ""}"`
}

export const listed = (items: ReadonlyArray<string>, separator: string, max: number): string => {
  const shown = items.slice(0, max).join(separator)
  return items.length > max ? `${shown} and ${items.length - max} more` : shown
}

const MAX_PATH_CHARS = 1024

const KEPT_IN_A_PATH = new Set(["\\", '"', "'"])

export const shownPath = (path: string): string => {
  const chars = Array.from(path)
  const shown = chars
    .slice(0, MAX_PATH_CHARS)
    .map((char) => (KEPT_IN_A_PATH.has(char) ? char : escapedChar(char)))
    .join("")
  return chars.length > MAX_PATH_CHARS ? `${shown}…` : shown
}
