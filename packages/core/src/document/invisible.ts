import { cutText } from "../cut-text.ts"

/** Marking, redaction, the shell-word check, the repo scan and `InvisibleCharacter` start here. */
export const INVISIBLE_CLASS = String.raw`\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800`

/** Every RGI ZWJ or tag sequence has its first joiner or tag character by its fourth code point. */
const EMOJI_SEQUENCE = String.raw`(?=[^\u200D][^]{0,2}[\u200D\u{E0020}-\u{E007F}])(?:\p{RGI_Emoji_ZWJ_Sequence}|\p{RGI_Emoji_Tag_Sequence})`

const INVISIBLE_ONE = String.raw`(?![\t\n\r\uFE0F])[${INVISIBLE_CLASS}]|(?<!\p{Emoji})\uFE0F|(?<=[0-9#*])\uFE0F(?!\u20E3)`

export const INVISIBLE_CHARACTER = new RegExp(`(?:${INVISIBLE_ONE})`, "u")

const scanning = (characters: string, run: boolean): RegExp =>
  new RegExp(`${EMOJI_SEQUENCE}|(${characters})${run ? "\\1*" : ""}`, "gv")

const SCANS = new WeakMap<RegExp, RegExp>()

/** Characters go-yaml and yaml read otherwise. go-yaml ends a line at a lone carriage return, U+0085, U+2028 and U+2029, skips a byte order mark at the start of any line, and reads a file as UTF-16, which holds NULs, when it starts like one. */
export const YAML_READ_OTHERWISE = /[\0\u0085\u2028\u2029]|\r(?!\n)|(?!^)\uFEFF/

export interface CharacterAt {
  readonly index: number
  readonly text: string
}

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

export function holdsInvisibleCharacter(text: string): boolean {
  return charactersIn(text, INVISIBLE_CHARACTER).next().done === false
}

export const codePointName = (codePoint: number): string =>
  `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`

export const LONE_SURROGATE = /[\uD800-\uDFFF]/u

const COUNT = new Intl.NumberFormat("en-US")

const INVISIBLE_RUN = scanning(`${INVISIBLE_ONE}|${LONE_SURROGATE.source}`, true)

export const ONE_LINE_CHARACTER = new RegExp(
  `${INVISIBLE_CHARACTER.source}|${LONE_SURROGATE.source}|[\\t\\n\\r]`,
  "u",
)

const ONE_LINE_RUN = scanning(ONE_LINE_CHARACTER.source, true)

const markOf = (run: string, character: string): string => {
  const name = codePointName(character.codePointAt(0) ?? 0)
  const count = run.length / character.length
  return count === 1 ? `[${name}]` : `[${name} ×${COUNT.format(count)}]`
}

export const MARK_PATTERN = String.raw`\[U\+[0-9A-F]{4,6}(?: ×[0-9][0-9,]*)?\]`

export interface MarkIn {
  readonly text: string
  readonly name: string
  readonly count: number
}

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

export const MAX_MARKS = 1_000

const CUT = `[The rest isn't shown: it holds more invisible characters than are marked, ${COUNT.format(MAX_MARKS)}.]`

function marked(text: string, runs: RegExp): string {
  let kept = ""
  let from = 0
  let marks = 0
  for (const found of text.matchAll(runs)) {
    const character = found[1]
    if (character === undefined) continue
    if (marks === MAX_MARKS) return `${kept}${text.slice(from, found.index)}${CUT}`
    kept += text.slice(from, found.index) + markOf(found[0], character)
    from = found.index + found[0].length
    marks++
  }
  return kept + text.slice(from)
}

export function markedInvisible(text: string): string {
  return marked(text, INVISIBLE_RUN)
}

const ESCAPE = "\u001b"

const COLOUR_SEQUENCE = new RegExp(`${ESCAPE}\\[([0-9;]*)m`, "gu")

/** Sequences with no text between them: only what the last one leaves is seen. */
const COLOUR_RUN = new RegExp(`(?:${COLOUR_SEQUENCE.source})+`, "gu")

const RESET = `${ESCAPE}[0m`

interface Colours {
  readonly text: string | undefined
  readonly background: string | undefined
  /** A bit for each row of STYLES that is on. */
  readonly styles: number
}

const PLAIN: Colours = { text: undefined, background: undefined, styles: 0 }

/** The codes that turn a style on, after the code that turns them off. */
const STYLES: ReadonlyArray<readonly [off: number, on: ReadonlyArray<number>]> = [
  [10, [11, 12, 13, 14, 15, 16, 17, 18, 19]],
  [22, [1, 2]],
  [23, [3, 20]],
  [24, [4, 21]],
  [25, [5, 6]],
  [27, [7]],
  [29, [9]],
  [50, [26]],
  [54, [51, 52]],
  [55, [53]],
  [65, [60, 61, 62, 63, 64]],
  [75, [73, 74]],
]

const STYLE_ON = new Map(STYLES.flatMap(([, on], bit) => on.map((code) => [code, 1 << bit])))

const STYLE_OFF = new Map(STYLES.map(([off], bit) => [off, 1 << bit]))

/** Some terminals drop a sequence's codes after these, such as a reset. */
const MAX_CODES = 16

const CUBE = [0, 95, 135, 175, 215, 255]

/** The colour as its red, green and blue. A terminal's theme picks the first 16 of the palette, so those are a number, one for a colour's dark and bright shade: terminals turn one into the other for bold, blinking or reversed text. */
function extendedColour([first = 0, ...rest]: ReadonlyArray<number>): string {
  if (rest.length > 0) return [first, ...rest].join(";")
  if (first < 16) return String(first % 8)
  const grey = first * 10 - 2312
  if (first > 231) return [grey, grey, grey].join(";")
  return [36, 6, 1].map((step) => CUBE[Math.floor((first - 16) / step) % 6]).join(";")
}

/** What a sequence's codes leave. Undefined for one that conceals the text after it (8), or that terminals read differently, so that some may. */
function coloursAfter(codes: ReadonlyArray<number>, before: Colours): Colours | undefined {
  let { text, background, styles } = before
  if (codes.length > MAX_CODES) return undefined
  for (let at = 0; at < codes.length; at++) {
    const code = codes[at] || 0
    const tens = Math.floor(code / 10)
    const named = code % 10 > 7 ? undefined : String(code % 10)
    if (code === 8 || code === 58 || code > 107) return undefined
    styles = code === 0 ? 0 : (styles | (STYLE_ON.get(code) ?? 0)) & ~(STYLE_OFF.get(code) ?? 0)
    if (code === 0) text = background = undefined
    else if (code === 39) text = undefined
    else if (code === 49) background = undefined
    else if (code === 38 || code === 48) {
      const size = { 2: 3, 5: 1 }[codes[at + 1] ?? 0]
      const values = codes.slice(at + 2, at + 2 + (size ?? 0))
      if (values.length !== size || !values.every((value) => value <= 255)) return undefined
      if (code === 38) text = extendedColour(values)
      else background = extendedColour(values)
      at += 1 + size
    } else if (named !== undefined && (tens === 3 || tens === 9)) text = named
    else if (named !== undefined && (tens === 4 || tens === 10)) background = named
  }
  return { text, background, styles }
}

/** What a run leaves, or undefined when a terminal may hide the text after it. */
function coloursAfterRun(run: string, before: Colours): Colours | undefined {
  let colours = before
  for (const [, codes = ""] of run.matchAll(COLOUR_SEQUENCE)) {
    const next = coloursAfter(
      codes.split(";").map((code) => Number.parseInt(code, 10)),
      colours,
    )
    if (next === undefined) return undefined
    colours = next
  }
  return colours.text !== undefined && colours.text === colours.background ? undefined : colours
}

/** The text with its colours and styles, which end with it, so that none is left for what is printed next. */
export function markedKeepingColour(text: string): string {
  let kept = ""
  let from = 0
  let colours = PLAIN
  const keeps = (run: string, index: number): boolean => {
    const next = coloursAfterRun(run, colours)
    if (next === undefined) return false
    kept += markedInvisible(text.slice(from, index)) + run
    colours = next
    from = index + run.length
    return true
  }
  for (const { 0: run, index } of text.matchAll(COLOUR_RUN)) {
    if (keeps(run, index)) continue
    for (const one of run.matchAll(COLOUR_SEQUENCE)) keeps(one[0], index + one.index)
  }
  const open =
    colours.text !== undefined || colours.background !== undefined || colours.styles !== 0
  return kept + markedInvisible(text.slice(from)) + (open ? RESET : "")
}

export function markedOneLine(text: string): string {
  return marked(text, ONE_LINE_RUN)
}

export function markedOneLineWithin(text: string, max: number): string {
  if (text.length <= max) {
    const whole = markedOneLine(text)
    if (whole.length <= max) return whole
  }
  return `${markedOneLine(startMarkedWithin(cutText(text, max), max - 1, markedOneLine))}…`
}

type Sequences = ReadonlyArray<readonly [start: number, end: number]>

const SEQUENCES = new RegExp(EMOJI_SEQUENCE, "gv")

const sequencesIn = (text: string): Sequences =>
  Array.from(text.matchAll(SEQUENCES), (found) => [found.index, found.index + found[0].length])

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

const startEnd = (text: string, length: number, sequences: Sequences): number => {
  if (
    text.charCodeAt(length) === 0x20e3 &&
    text.charCodeAt(length - 1) === 0xfe0f &&
    /[0-9#*]/u.test(text.charAt(length - 2))
  )
    return length + 1
  return sequenceAround(sequences, length)?.[1] ?? length
}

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

export interface InvisibleAt {
  readonly line: number
  readonly column: number
  readonly codePoint: number
}

export function* invisibleCharactersIn(text: string): Generator<InvisibleAt> {
  let line = 1
  let lineStart = 0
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
