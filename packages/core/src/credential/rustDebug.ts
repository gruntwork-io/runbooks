/**
 * What Rust's `{:?}` writes for a string, which the credential plugins' refusals
 * quote their values in, and what `str::escape_debug` writes, which the Google
 * plugin quotes a configuration's name in, as a fake writes the same refusals.
 * In Rust 1.100, which the plugins are built with (their mise.toml and
 * `rust-version`), the two differ only in a single quote, which `escape_debug`
 * escapes. Before 1.100, `escape_debug` kept a Grapheme_Extend mark raw unless
 * it began the text.
 *
 * Rust writes a character as `\u{hex}` when it is a control character, in
 * private use, white space, a Grapheme_Extend mark, default-ignorable, a format
 * character or unassigned (`char::escape_debug_ext` in core/src/char/methods.rs
 * of Rust 1.100), except printable ASCII and U+FF9E and U+FF9F. Each of those
 * is a Unicode property a regular expression can name, so the rule is Rust's
 * own, with one difference: the tables are the JavaScript runtime's, not
 * Rust's. Rust 1.100 holds Unicode 18.0; the runtime holds the version in
 * `process.versions.unicode`. A character Unicode added after that version is
 * unassigned to the runtime, so this escapes it. Rust escapes it only if it is
 * a mark, default-ignorable or a format character, and prints it otherwise.
 * That is the one difference left: every class Rust escapes is matched.
 */

/** What Rust writes for these characters by name. */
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

/** `char` as Rust's `char::escape_debug_ext` writes it. */
const escapedChar = (char: string, escapeSingleQuote: boolean): string => {
  if (char === "'") return escapeSingleQuote ? "\\'" : char
  const named = NAMED[char]
  if (named !== undefined) return named
  const code = char.codePointAt(0) ?? 0
  // The halfwidth katakana marks are Grapheme_Extend, and Rust keeps them.
  if ((code >= 0x20 && code <= 0x7e) || code === 0xff9e || code === 0xff9f) return char
  return WRITTEN_AS_CODE_POINT.test(char) ? `\\u{${code.toString(16)}}` : char
}

/** `text` in double quotes as Rust's `{:?}` writes it, a single quote left as it is. */
export const debugQuoted = (text: string): string =>
  `"${Array.from(text, (char) => escapedChar(char, false)).join("")}"`

/** `text` as Rust's `str::escape_debug` writes it: no quotes around it, and a single quote escaped. */
export const escapeDebug = (text: string): string =>
  Array.from(text, (char) => escapedChar(char, true)).join("")
