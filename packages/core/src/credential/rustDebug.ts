/** What Rust's `{:?}` writes for these characters in a string. */
const ESCAPED: { readonly [char: string]: string } = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\0": "\\0",
  '"': '\\"',
  "\\": "\\\\",
}

/**
 * `text` in quotes as Rust's `{:?}` writes it, which the plugins' refusals
 * show: a control, format or separator character, or a combining mark,
 * that has no name above is written `\u{code}`.
 */
export const debugQuoted = (text: string): string =>
  `"${Array.from(text)
    .map((char) =>
      Object.hasOwn(ESCAPED, char)
        ? ESCAPED[char]
        : /[\p{C}\p{Z}\p{Mn}\p{Me}]/u.test(char) && char !== " "
          ? `\\u{${char.codePointAt(0)?.toString(16)}}`
          : char,
    )
    .join("")}"`
