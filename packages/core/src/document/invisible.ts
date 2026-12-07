import { cutText } from "../cut-text.ts"

/**
 * The inside of a character class that holds every character a reader
 * doesn't see: the one set that marking (`INVISIBLE_CHARACTER`), redaction
 * (`SPLITTING_RUN`) and a shell word's check (`unsafeShellWord`) start from.
 * Each takes out its own exceptions: marking, U+FE0F after a character that
 * takes it, a U+200D or tag character inside a recommended emoji sequence
 * and what lays a text out; redaction, ESC.
 */
export const INVISIBLE_CLASS = String.raw`\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800`

/**
 * The emoji sequences Unicode recommends for general interchange (RGI) that
 * hold a U+200D or a tag character, as a regular expression's source: the
 * ZWJ sequences (a family, a rainbow flag, a woman technologist with a skin
 * tone, a couple with a heart) and the tag sequences (the flags of England,
 * Scotland and Wales), each drawn as one emoji. The properties are
 * properties of strings, so the source compiles only with the `v` flag, and
 * they follow the Unicode version of the runtime: an emoji it doesn't know
 * yet is no sequence, so its joiners are marked.
 *
 * The lookahead first is for speed alone: a sequence has its first joiner or
 * tag character by its fourth code point (an emoji, then a skin tone or
 * U+FE0F), so a text with none there is passed at a position in a few
 * steps, where the properties alone take a V8 about 350 ns at each one. A
 * regular expression that starts with the sequences reads a text left to
 * right and takes each sequence whole, so the joiners and tags in it are
 * never reached as characters of their own.
 */
const EMOJI_SEQUENCE = String.raw`(?=[^\u200D][^]{0,2}[\u200D\u{E0020}-\u{E007F}])(?:\p{RGI_Emoji_ZWJ_Sequence}|\p{RGI_Emoji_Tag_Sequence})`

/**
 * One character of those a reader doesn't see, on its own, as a regular
 * expression's source: the rule of `INVISIBLE_CHARACTER`.
 */
const INVISIBLE_ONE = String.raw`(?![\t\n\r\uFE0F])[${INVISIBLE_CLASS}]|(?<!\p{Emoji})\uFE0F|(?<=[0-9#*])\uFE0F(?!\u20E3)`

/**
 * The characters a reader doesn't see, or that change how the text around
 * them reads, so the text a person reads is not the text that runs
 * (Trojan Source, CVE-2021-42574). One rule for the repo's own scan
 * (scripts/source/invisible-characters.test.ts), a next run's scripts
 * (`InvisibleCharacter` in the protocol, which a window marks with this
 * rule too), a sign-in error's words (gitAuth/live.ts) and what redaction
 * looks past (`SPLITTING_RUN`, which has two exceptions of its own):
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
 * - Each control character (`\p{Cc}`, C0, DEL and C1):
 *   Chromium draws NUL, backspace and DEL as nothing, and the rest
 *   as a blank, which no reader tells from a space.
 * - The line separator U+2028, the paragraph separator U+2029 and the
 *   blank Braille pattern U+2800: Chromium draws each as a blank no reader
 *   tells from a space.
 * - But U+FE0F, which asks for an emoji's colour form, only after a
 *   character that takes it: an emoji character (`\p{Emoji}`, as ⚠ in a
 *   warning, © or 😀), or a digit, # or * with the keycap U+20E3 after it
 *   (`1`, U+FE0F, U+20E3). Anywhere else it draws as nothing, so it is
 *   listed: after a letter, a space or another U+FE0F, and after a digit,
 *   # or * with no keycap, which `\p{Emoji}` holds too but which draws as
 *   itself. And the tab and the line feed, which lay a text out, and the
 *   carriage return, which ends each line of a file written on Windows and
 *   reads as the line end it is. None is listed anywhere.
 * - And U+200D, the zero-width joiner, and the tag characters, only inside
 *   a recommended emoji sequence (`EMOJI_SEQUENCE`): a family, a rainbow
 *   flag, a person with a skin tone and a job, and the flags of England,
 *   Scotland and Wales are one emoji, drawn as one. Any other joiner is
 *   listed, though a font may draw the pictures on either side of it as one:
 *   alone, beside a letter, at either end of a text, beside another joiner,
 *   or between two pictographs that make no sequence, such as two faces, ©
 *   and ®, or a person with two skin tones. So is any other tag character,
 *   which hides the text it spells.
 *
 * One character on its own, as a lone code point is: it has no neighbours to
 * make a sequence with, so every joiner and tag character is in it. Text is
 * read with `charactersIn`, `holdsInvisibleCharacter` and the marks, which
 * pass a sequence's. Without the `g` flag, so `test` keeps no state between
 * calls.
 */
export const INVISIBLE_CHARACTER = new RegExp(`(?:${INVISIBLE_ONE})`, "u")

/**
 * The characters of `characters`, a regular expression's source for one
 * character, that a text holds outside the emoji sequences, as the scan
 * `charactersIn` makes: group 1 holds the character, and a match with no
 * group 1 is a sequence read past. With `run`, group 1 is followed by the
 * run of that character (`(a)\1*`).
 */
const scanning = (characters: string, run: boolean): RegExp =>
  new RegExp(`${EMOJI_SEQUENCE}|(${characters})${run ? "\\1*" : ""}`, "gv")

/** `scanning`, for each regular expression of one character that `charactersIn` was given. */
const SCANS = new WeakMap<RegExp, RegExp>()

/** One character a text holds and where: `index` is in UTF-16 units. */
export interface CharacterAt {
  readonly index: number
  readonly text: string
}

/**
 * Each match of `characters`, a regular expression for one character such as
 * `INVISIBLE_CHARACTER`, in `text`, in order, but one inside a recommended
 * emoji sequence: the one rule a text is read by, for a window's marks, a
 * word's check, a path's encoding and the repo's scan. It reads the text
 * once, left to right, a sequence whole, so `characters` is never matched at
 * a joiner or a tag character that a sequence holds. Its flags are not read.
 */
export function* charactersIn(text: string, characters: RegExp): Generator<CharacterAt> {
  let scan = SCANS.get(characters)
  if (scan === undefined) {
    scan = scanning(characters.source, false)
    SCANS.set(characters, scan)
  }
  for (const found of text.matchAll(scan)) {
    if (found[1] !== undefined) yield { index: found.index, text: found[1] }
  }
}

/** Whether `text` holds a character a reader doesn't see (`INVISIBLE_CHARACTER`), one in an emoji sequence aside. */
export function holdsInvisibleCharacter(text: string): boolean {
  return charactersIn(text, INVISIBLE_CHARACTER).next().done === false
}

/** A code point as Unicode names it: U+202E, U+00AD. A window's mark and a text's say it alike. */
export const codePointName = (codePoint: number): string =>
  `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`

/**
 * Half of a character: a UTF-16 surrogate with no partner. No UTF-8 holds
 * one, so a reader gets U+FFFD in its place and can't tell what was sent.
 * Not in `INVISIBLE_CHARACTER`, which a window and a next run's count
 * share, and which a path is percent-encoded by (`encodeURIComponent`
 * throws on one): only what writes marks for a reader with no window
 * (`markedInvisible`, `markedOneLine`) and names a word (`namedWord`)
 * writes it as one. With the `u` flag, a whole character past U+FFFF, two
 * surrogates, is not a match.
 */
export const LONE_SURROGATE = /[\uD800-\uDFFF]/u

const COUNT = new Intl.NumberFormat("en-US")

/** A run of one invisible character or lone surrogate, the character captured, or an emoji sequence to read past. */
const INVISIBLE_RUN = scanning(`${INVISIBLE_ONE}|${LONE_SURROGATE.source}`, true)

/**
 * A character `markedOneLine` marks, and a word names (`namedWord`): an
 * invisible character, a lone surrogate, a tab or a line break. One
 * character on its own, as `INVISIBLE_CHARACTER` is: read a text with
 * `charactersIn`. Without the `g` flag.
 */
export const ONE_LINE_CHARACTER = new RegExp(
  `${INVISIBLE_CHARACTER.source}|${LONE_SURROGATE.source}|[\\t\\n\\r]`,
  "u",
)

/** A run of one `ONE_LINE_CHARACTER`, the character captured, or an emoji sequence to read past. */
const ONE_LINE_RUN = scanning(ONE_LINE_CHARACTER.source, true)

/** The mark for a run of one character: `[U+202E]`, or `[U+200B ×3]` for a run of three. */
const markOf = (run: string, character: string): string => {
  const name = codePointName(character.codePointAt(0) ?? 0)
  const count = run.length / character.length
  return count === 1 ? `[${name}]` : `[${name} ×${COUNT.format(count)}]`
}

/**
 * A mark `markedInvisible` or `markedOneLine` writes, `[U+202E]` or
 * `[U+200B ×1,000]`, as a regular expression's source that compiles with no
 * flags, as a form field's `regex` rule compiles one: so a value an agent
 * copied, marks and all, from what it was given can be told by them.
 */
export const MARK_PATTERN = String.raw`\[U\+[0-9A-F]{4,6}(?: ×[0-9][0-9,]*)?\]`

/** A mark in a text (`MARK_PATTERN`), as `marksIn` finds it. */
export interface MarkIn {
  /** The mark as written: `[U+200B ×3]`. */
  readonly text: string
  /** The character's code point, as `codePointName` writes it: `U+200B`. */
  readonly name: string
  /** How many of the character the mark stands for: 3 for `[U+200B ×3]`, 1 for `[U+202E]`. */
  readonly count: number
}

/**
 * The first `max` different marks in `text` (`MARK_PATTERN`), in the order
 * they come: where a text that holds one was copied from what an agent was
 * given, marks and all, and is not the characters they stand for. The one
 * check a form's rule for a path (DirPicker) and an agent's arguments
 * (`runbooks mcp`) share.
 */
export function marksIn(text: string, max: number): ReadonlyArray<MarkIn> {
  const found = new Map<string, MarkIn>()
  for (const [mark] of text.matchAll(new RegExp(MARK_PATTERN, "gu"))) {
    if (found.size === max) break
    const [name = "", times] = mark.slice(1, -1).split(" ×")
    found.set(mark, {
      text: mark,
      name,
      count: times === undefined ? 1 : Number(times.replaceAll(",", "")),
    })
  }
  return [...found.values()]
}

/**
 * The marks one text gets, at most, written out or drawn (app-renderer's
 * `ScriptText`): past them the rest of the text is cut, and the text says
 * so, so a text marked stays near the size of what it keeps, whatever it
 * holds, and nothing past them is said raw.
 */
export const MAX_MARKS = 1_000

/** What takes the place of the rest of a text with more runs than `MAX_MARKS`. */
const CUT = `[The rest isn't shown: it holds more invisible characters than are marked, ${COUNT.format(MAX_MARKS)}.]`

/** `text` with each run `runs` finds written as its mark, up to `MAX_MARKS`, the rest cut. */
function marked(text: string, runs: RegExp): string {
  let kept = ""
  let from = 0
  let marks = 0
  for (const found of text.matchAll(runs)) {
    const character = found[1]
    // An emoji sequence, read past.
    if (character === undefined) continue
    if (marks === MAX_MARKS) return `${kept}${text.slice(from, found.index)}${CUT}`
    kept += text.slice(from, found.index) + markOf(found[0], character)
    from = found.index + found[0].length
    marks++
  }
  return kept + text.slice(from)
}

/**
 * `text` with each run of one invisible character (`INVISIBLE_CHARACTER`)
 * or lone surrogate (`LONE_SURROGATE`) written as a mark that names its
 * code point, as a window marks it in what it draws (app-renderer's
 * `ScriptText`, which draws the invisible ones): `[U+202E]`, or
 * `[U+200B ×3]` for a run of three. For text an agent or a terminal
 * reads, where no mark can be drawn: ESC and BEL can't start a terminal
 * sequence, and U+202E can't reorder the line. Past `MAX_MARKS` marks the
 * rest is cut, and the text says so.
 */
export function markedInvisible(text: string): string {
  return marked(text, INVISIBLE_RUN)
}

const ESCAPE = "\u001b"

/** A colour sequence: ESC, `[`, digits and semicolons, `m`. A terminal draws it in colour and does nothing else with it. */
const COLOUR_SEQUENCE = new RegExp(`${ESCAPE}\\[[0-9;]*m`, "gu")

/**
 * `text` marked as `markedInvisible` marks it, but for each colour
 * sequence (`ESC[31m`), which stays: for a script's output a terminal
 * prints, where colour is wanted and any other escape sequence, such as
 * one that moves the cursor or sets the title, is not. A mark names the
 * ESC that starts one.
 */
export function markedKeepingColour(text: string): string {
  let kept = ""
  let from = 0
  for (const found of text.matchAll(COLOUR_SEQUENCE)) {
    kept += markedInvisible(text.slice(from, found.index)) + found[0]
    from = found.index + found[0].length
  }
  return kept + markedInvisible(text.slice(from))
}

/**
 * `text`, meant as one line, such as a path, marked as `markedInvisible`
 * marks it, and each tab and line break too, as `ScriptText` draws one
 * line (`oneLine`): for a tooltip or a label, where no mark can be drawn
 * and a tab or a line break would pass for a space.
 */
export function markedOneLine(text: string): string {
  return marked(text, ONE_LINE_RUN)
}

/**
 * `text` as one line, marked as `markedOneLine` marks it, in at most `max`
 * characters: a text that doesn't fit is its longest start whose marks fit,
 * then "…". For a tooltip or a label that names something a runbook or a
 * tool gave, which may run to a megabyte. A start is cut between
 * characters, so never inside a mark or half a character, and only the
 * first `max` characters of a long text are read.
 */
export function markedOneLineWithin(text: string, max: number): string {
  if (text.length <= max) {
    const whole = markedOneLine(text)
    if (whole.length <= max) return whole
  }
  // A mark is never shorter than the character it names, so what fits is in the first `max`.
  return `${markedOneLine(startMarkedWithin(cutText(text, max), max - 1, markedOneLine))}…`
}

/** Each emoji sequence of a text, where it starts and ends in UTF-16 units, in order. */
type Sequences = ReadonlyArray<readonly [start: number, end: number]>

/** The emoji sequences (`EMOJI_SEQUENCE`) of `text`, as the scan of `charactersIn` reads them. */
const SEQUENCES = new RegExp(EMOJI_SEQUENCE, "gv")

const sequencesIn = (text: string): Sequences =>
  Array.from(text.matchAll(SEQUENCES), (found) => [found.index, found.index + found[0].length])

/** The sequence that `position` is inside, after its start and before its end, if any. */
function sequenceAround(sequences: Sequences, position: number): Sequences[number] | undefined {
  let [low, high] = [0, sequences.length - 1]
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const sequence = sequences[mid]
    if (sequence === undefined) return undefined
    if (position <= sequence[0]) high = mid - 1
    else if (position >= sequence[1]) low = mid + 1
    else return sequence
  }
  return undefined
}

/**
 * Where a start of `text` that is `length` long ends: at `length`, or after
 * the character that completes a pair when `length` falls inside one:
 *
 * - Between the U+FE0F and the keycap's U+20E3 after it, which a digit, # or
 *   * has before it. A start that ends between them marks the selector alone
 *   (`1[U+FE0F]`, 9 characters), longer than the start that holds the
 *   keycap, which marks as itself (3).
 * - Inside an emoji sequence (`sequences`). A start that ends there marks
 *   each joiner or tag character it holds alone (`[U+200D]`, 8 characters),
 *   longer than the start that holds the whole sequence, which marks as
 *   itself (a family of four is 11).
 *
 * These are the places a longer start marks shorter. The start that holds
 * the whole pair is the longer one and fits when the shorter does, so a
 * length between them stands for it.
 */
const startEnd = (text: string, length: number, sequences: Sequences): number => {
  if (
    text.charCodeAt(length) === 0x20e3 &&
    text.charCodeAt(length - 1) === 0xfe0f &&
    /[0-9#*]/u.test(text.charAt(length - 2))
  )
    return length + 1
  return sequenceAround(sequences, length)?.[1] ?? length
}

/**
 * The longest start of `text` that `mark` (`markedInvisible` or
 * `markedOneLine`) writes in at most `max` characters: so a text cut to
 * fit once marked is never cut inside a mark, as a mark is longer than the
 * character it names, nor in half a character (`cutText`). A longer start
 * marks no shorter, but at a keycap or inside an emoji sequence, which
 * `startEnd` steps over, so it is found by halving. A start that ends
 * inside a sequence marks what the sequence holds and is longer for it,
 * except where it ends before the sequence's first joiner or tag character,
 * so when the whole sequence doesn't fit, the starts inside it are tried, the
 * longest first: an emoji that comes before its joiner is a start of its own.
 */
export function startMarkedWithin(
  text: string,
  max: number,
  mark: (text: string) => string,
): string {
  const fits = (start: string) => mark(start).length <= max
  if (fits(text)) return text
  const sequences = sequencesIn(text)
  const startOf = (length: number) => cutText(text, startEnd(text, length, sequences))
  let [low, high] = [0, text.length]
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(startOf(mid))) low = mid
    else high = mid - 1
  }
  const found = startOf(low)
  const inside = sequenceAround(sequences, low + 1)
  if (inside !== undefined)
    for (let length = inside[1] - 1; length > found.length; length--) {
      const start = cutText(text, length)
      if (start.length > found.length && fits(start)) return start
    }
  return found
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
 * Each invisible character in `text` (`INVISIBLE_CHARACTER`), in order, but
 * a joiner or a tag character in a recommended emoji sequence: the repo's
 * scan and a next run's scripts find them alike. It reads the text
 * once, line breaks too, so a long line of them takes no longer than many
 * short ones, and a caller that wants the first few stops early.
 */
export function* invisibleCharactersIn(text: string): Generator<InvisibleAt> {
  let line = 1
  let lineStart = 0
  // The first line break not yet passed, if there is one.
  let nextBreak = text.indexOf("\n")
  for (const found of charactersIn(text, INVISIBLE_CHARACTER)) {
    while (nextBreak >= 0 && nextBreak < found.index) {
      line++
      lineStart = nextBreak + 1
      nextBreak = text.indexOf("\n", lineStart)
    }
    yield { line, column: found.index - lineStart + 1, codePoint: found.text.codePointAt(0) ?? 0 }
  }
}
