/**
 * The characters a reader doesn't see, or that change how the text around
 * them reads, so the text a person reads is not the text that runs
 * (Trojan Source, CVE-2021-42574). One rule, ruled 2026-11-30, for the
 * repo's own scan (scripts/source/invisible-characters.test.ts), a next run's
 * scripts (`InvisibleCharacter` in the protocol) and a sign-in error's
 * words (gitAuth/live.ts):
 *
 * - Each format character (`\p{Cf}`): zero-width characters, the
 *   zero-width non-joiner Persian and Indic text use, direction marks, bidi
 *   embeddings, overrides and isolates, the soft hyphen, the byte order
 *   mark and the tag characters.
 * - Each default-ignorable code point (`\p{Default_Ignorable_Code_Point}`),
 *   which a font draws as nothing: the combining grapheme joiner U+034F,
 *   the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), and the variation
 *   selectors U+FE00 to U+FE0E and U+E0100 to U+E01EF, which pick a CJK
 *   ideograph's variant.
 * - But U+FE0F, which asks for an emoji's colour form, as after ⚠ in a
 *   warning. It is listed nowhere.
 *
 * One character, without the `g` flag, so `test` keeps no state between
 * calls: a scan makes its own global copy from `source`.
 */
export const INVISIBLE_CHARACTER = /(?!\uFE0F)[\p{Cf}\p{Default_Ignorable_Code_Point}]/u

/** Where an invisible character is in a text, as the repo's scan names one: `line:column U+XXXX`. */
export interface InvisibleAt {
  /** Its line, from 1, the text split at each `\n`. */
  readonly line: number
  /** Its column, from 1, in UTF-16 code units, as an editor counts them. */
  readonly column: number
  readonly codePoint: number
}

/**
 * Each invisible character in `text` (`INVISIBLE_CHARACTER`), in order: the
 * repo's scan and a next run's scripts find them alike. It reads the text
 * once, so a caller that wants the first few stops early.
 */
export function* invisibleCharactersIn(text: string): Generator<InvisibleAt> {
  const scan = new RegExp(INVISIBLE_CHARACTER.source, "gu")
  let line = 1
  let lineStart = 0
  let read = 0
  for (const found of text.matchAll(scan)) {
    for (
      let at = text.indexOf("\n", read);
      at >= 0 && at < found.index;
      at = text.indexOf("\n", at + 1)
    ) {
      line++
      lineStart = at + 1
    }
    read = found.index
    yield { line, column: found.index - lineStart + 1, codePoint: found[0].codePointAt(0) ?? 0 }
  }
}
