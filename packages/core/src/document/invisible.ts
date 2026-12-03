/**
 * The characters a reader doesn't see, or that change how the text around
 * them reads, so the text a person reads is not the text that runs
 * (Trojan Source, CVE-2021-42574). One rule, ruled 2026-11-30, for the
 * repo's own scan (scripts/source/invisible-characters.test.ts), a next run's
 * scripts (`InvisibleCharacter` in the protocol, which a window marks
 * with this rule too) and a sign-in error's words (gitAuth/live.ts):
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
 * - Each control character (`\p{Cc}`, C0, DEL and C1), added on review of
 *   #1731: Chromium draws NUL, backspace and DEL as nothing, and the rest
 *   as a blank, which no reader tells from a space.
 * - But U+FE0F, which asks for an emoji's colour form, as after ⚠ in a
 *   warning; the tab and the line feed, which lay a text out; and the
 *   carriage return, which ends each line of a file written on Windows and
 *   reads as the line end it is. None is listed anywhere.
 *
 * A blank that draws as one passes: U+2028 and U+2029, which Chromium
 * draws as a space, and U+2800, the blank Braille pattern.
 *
 * One character, without the `g` flag, so `test` keeps no state between
 * calls: a scan makes its own global copy from `source`.
 */
export const INVISIBLE_CHARACTER =
  /(?!\uFE0F)(?![\t\n\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u

/** A code point as Unicode names it: U+202E, U+00AD. A window's mark and a text's say it alike. */
export const codePointName = (codePoint: number): string =>
  `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`

const COUNT = new Intl.NumberFormat("en-US")

/** A run of one invisible character, the character captured. */
const INVISIBLE_RUN = new RegExp(`(${INVISIBLE_CHARACTER.source})\\1*`, "gu")

/**
 * `text` with each run of one invisible character (`INVISIBLE_CHARACTER`)
 * written as a mark that names its code point, as a window marks it in
 * what it draws (app-renderer's `ScriptText`): `[U+202E]`, or
 * `[U+200B ×3]` for a run of three. For text an agent or a terminal
 * reads, where no mark can be drawn: ESC and BEL can't start a terminal
 * sequence, and U+202E can't reorder the line.
 */
export function markedInvisible(text: string): string {
  return text.replace(INVISIBLE_RUN, (run: string, character: string) => {
    const name = codePointName(character.codePointAt(0) ?? 0)
    const count = run.length / character.length
    return count === 1 ? `[${name}]` : `[${name} ×${COUNT.format(count)}]`
  })
}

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
 * once, line breaks too, so a long line of them takes no longer than many
 * short ones, and a caller that wants the first few stops early.
 */
export function* invisibleCharactersIn(text: string): Generator<InvisibleAt> {
  const scan = new RegExp(INVISIBLE_CHARACTER.source, "gu")
  let line = 1
  let lineStart = 0
  // The first line break not yet passed, if there is one.
  let nextBreak = text.indexOf("\n")
  for (const found of text.matchAll(scan)) {
    while (nextBreak >= 0 && nextBreak < found.index) {
      line++
      lineStart = nextBreak + 1
      nextBreak = text.indexOf("\n", lineStart)
    }
    yield { line, column: found.index - lineStart + 1, codePoint: found[0].codePointAt(0) ?? 0 }
  }
}
