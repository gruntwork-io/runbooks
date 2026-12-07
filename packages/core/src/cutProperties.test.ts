import { describe, it } from "bun:test"
import { cutText } from "./cut-text.ts"
import {
  holdsInvisibleCharacter,
  INVISIBLE_CHARACTER,
  markedOneLine,
  markedOneLineWithin,
} from "./document/invisible.ts"
import { namedWord } from "./domain/exec/blockEnv.ts"

// A runbook's text, cut to a limit for a message, a label or a tooltip, is
// cut by UTF-16 code units, and the cut must not leave half a character, a
// mark that names nothing or a character a reader doesn't see written as it
// is. Hand-picked texts miss the places where those meet, such as a keycap
// (a digit, U+FE0F, U+20E3) cut after its U+FE0F, so this test holds
// `cutText`, `markedOneLineWithin` and `namedWord` to their contracts over
// every text of one, two or three of the characters that break them, at
// every limit from 0 to 14, a limit shorter than most marks.
//
// `cutText` returns the exact start of the text. `markedOneLineWithin` and
// `namedWord` return the whole text, marked or named, when it fits, and
// otherwise its longest start that fits, then `…`: each property says which
// start, so a function that keeps the right length of the wrong text fails.

/** A character, or the few that make one, from its code points. */
const atom = (...codePoints: ReadonlyArray<number>): string => String.fromCodePoint(...codePoints)

/**
 * The pieces a text is made of: a letter, a letter with a mark, an emoji
 * (two code units), a family joined by ZWJ (eight), England's flag, a black
 * flag and its tag characters (fourteen), a bare ZWJ, a keycap, a `#` with
 * its emoji selector, a bidi override, a zero-width space, a line break, a
 * tab, each half of a surrogate pair alone, and a backtick. The family and
 * the flag are recommended emoji sequences, whose ZWJ and tag characters are
 * written as they are; any other ZWJ or tag is named, so a bare ZWJ beside an
 * emoji, or a cut of a sequence, makes one.
 */
const ATOMS: ReadonlyArray<string> = [
  "a",
  atom(0xe9),
  atom(0x1f600),
  atom(0x1f469, 0x200d, 0x1f469, 0x200d, 0x1f467),
  atom(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f),
  atom(0x200d),
  atom(0x31, 0xfe0f, 0x20e3),
  atom(0x202e),
  atom(0x200b),
  "\n",
  "\t",
  atom(0xd800),
  atom(0xdc00),
  "`",
  atom(0x23, 0xfe0f),
]

/** Every text of one, two or three atoms. */
const TEXTS: ReadonlyArray<string> = ATOMS.flatMap((first) => [
  first,
  ...ATOMS.flatMap((second) => [first + second, ...ATOMS.map((third) => first + second + third)]),
])

/** The limits each text is cut at. */
const MAXES: ReadonlyArray<number> = Array.from({ length: 15 }, (_, max) => max)

/** A surrogate with no partner: no UTF-8 holds one. With the `u` flag a whole character past U+FFFF is not a match. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u

/** A line break or a tab, which a one-line text holds none of. */
const LINE_OR_TAB = /[\n\r\t]/

/** A digit, `#` or `*` and its U+FE0F, last: a keycap cut before its U+20E3. */
const KEYCAP_CUT_AFTER_SELECTOR = new RegExp(`[0-9#*]${atom(0xfe0f)}$`, "u")

/** The same, then the `…` a cut word ends in. */
const KEYCAP_CUT_BEFORE_ELLIPSIS = new RegExp(`[0-9#*]${atom(0xfe0f)}…$`, "u")

/** What a function gave that breaks a property, and, for a property that says exactly what it should be, what it should have been. */
interface Mismatch {
  readonly result: string
  readonly expected?: string
}

/** A case a property fails: the text, the limit, and the mismatch. */
type Failure = Mismatch & {
  readonly property: string
  readonly text: string
  readonly max: number
}

/** Nothing when `result` is `expected`, and the mismatch when it isn't. */
const differs = (result: string, expected: string): Mismatch | undefined =>
  result === expected ? undefined : { result, expected }

/** What `cutText` is: the first `max` code units of the text, one fewer when that parts a surrogate pair. */
const startOf = (text: string, max: number): string => {
  const length = Math.min(text.length, max)
  const parts =
    length > 0 &&
    length < text.length &&
    /[\uD800-\uDBFF]/.test(text.charAt(length - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(length))
  return text.slice(0, parts ? length - 1 : length)
}

/**
 * The longest start of `text`, in whole code points, that `fits`, and that
 * doesn't end between a keycap's U+FE0F and its U+20E3: a start that does
 * marks and names the U+FE0F alone, longer than the keycap it cuts.
 */
const longestStart = (text: string, fits: (start: string) => boolean): string => {
  const characters = Array.from(text)
  for (let length = characters.length; length >= 0; length--) {
    const start = characters.slice(0, length).join("")
    const partsKeycap =
      KEYCAP_CUT_AFTER_SELECTOR.test(start) && text.slice(start.length).startsWith(atom(0x20e3))
    if (fits(start) && !partsKeycap) return start
  }
  return ""
}

/** What `markedOneLineWithin` is: the whole text marked when it fits in `max`, else its longest start whose marks fit in one less, then `…`. */
const markedWithin = (text: string, max: number): string => {
  const whole = markedOneLine(text)
  if (whole.length <= max) return whole
  const start = longestStart(text, (candidate) => markedOneLine(candidate).length < max)
  return `${markedOneLine(start)}…`
}

/**
 * A recommended emoji sequence that holds a ZWJ or a tag character, which a
 * text keeps as it is, or else a character `namedWord` writes as its name: an
 * invisible one, a lone surrogate, a tab or a line break. The sequences are
 * the properties alone, which `invisible.ts` reads behind a lookahead.
 */
const NAMED_CHARACTER = new RegExp(
  String.raw`\p{RGI_Emoji_ZWJ_Sequence}|\p{RGI_Emoji_Tag_Sequence}|(${INVISIBLE_CHARACTER.source}|[\uD800-\uDFFF]|[\t\n\r])`,
  "gv",
)

/** `text` with each character `namedWord` names written as `<U+XXXX>`, and each emoji sequence as it is. */
const displayed = (text: string): string =>
  text.replace(NAMED_CHARACTER, (matched: string, character: string | undefined) =>
    character === undefined
      ? matched
      : `<U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`,
  )

/** `text` with each `<U+XXXX>` read back as the character it names. */
const readBack = (text: string): string =>
  text.replace(/<U\+([0-9A-F]{4,6})>/g, (_name, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  )

/** What `namedWord` is: the whole text named when it fits in `max`, else its longest start whose names fit in `max`, then `…`. */
const namedWithin = (text: string, max: number): string => {
  const whole = displayed(text)
  if (whole.length <= max) return whole
  const start = longestStart(text, (candidate) => displayed(candidate).length <= max)
  return `${displayed(start)}…`
}

/** A property of one of the three functions: its name, the fix when it fails, and what it finds wrong with a result. */
interface Property {
  readonly name: string
  /** What to change, in a failure's words. */
  readonly fix: string
  /** The mismatch when `text` at `max` breaks the property, and nothing when it holds. */
  readonly broken: (text: string, max: number) => Mismatch | undefined
}

const WITHIN_AT_MOST_MAX = "markedOneLineWithin is at most max characters"
const NAMED_WRITES_NOTHING_RAW =
  "namedWord writes no line break, tab, invisible character or lone surrogate as it is"
const NAMED_IS_LONGEST_START = "namedWord is the whole text when it fits, else its longest start"

const PROPERTIES: ReadonlyArray<Property> = [
  {
    name: "cutText is the start of the text",
    fix: "make cutText (packages/core/src/cut-text.ts) return the text's exact start, never splitting a surrogate pair",
    broken: (text, max) => differs(cutText(text, max), startOf(text, max)),
  },
  {
    name: WITHIN_AT_MOST_MAX,
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) return at most max characters, whatever the max",
    broken: (text, max) => {
      const within = markedOneLineWithin(text, max)
      return within.length > max ? { result: within } : undefined
    },
  },
  {
    name: "markedOneLineWithin writes no line break, tab, invisible character or lone surrogate as it is",
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) mark each line break, tab, invisible character and lone surrogate it keeps, and never cut a mark",
    broken: (text, max) => {
      const within = markedOneLineWithin(text, max)
      return LINE_OR_TAB.test(within) ||
        holdsInvisibleCharacter(within) ||
        LONE_SURROGATE.test(within)
        ? { result: within }
        : undefined
    },
  },
  {
    name: "markedOneLineWithin is markedOneLine when that fits",
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) return markedOneLine(text) whole when it fits in max",
    broken: (text, max) => {
      const whole = markedOneLine(text)
      return whole.length <= max ? differs(markedOneLineWithin(text, max), whole) : undefined
    },
  },
  {
    name: "markedOneLineWithin is the marked longest start that fits, then …, when it cuts",
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) keep the longest start whose marks fit in max less one, then …, never ending between a keycap's U+FE0F and its U+20E3: cut before the U+FE0F, or keep the keycap whole",
    broken: (text, max) =>
      // A max of 0 has no start to keep: no contract holds, and the first exemption names it.
      max >= 1 && markedOneLine(text).length > max
        ? differs(markedOneLineWithin(text, max), markedWithin(text, max))
        : undefined,
  },
  {
    name: "namedWord is at most max plus one characters",
    fix: "make namedWord (packages/core/src/domain/exec/blockEnv.ts) return at most max characters and the …",
    broken: (text, max) => {
      const named = namedWord(text, max)
      return named.length > max + 1 ? { result: named } : undefined
    },
  },
  {
    name: NAMED_WRITES_NOTHING_RAW,
    fix: "make namedWord (packages/core/src/domain/exec/blockEnv.ts) name each line break, tab, invisible character and lone surrogate it keeps, and never end between a keycap's U+FE0F and its U+20E3: cut before the U+FE0F, or keep the keycap whole",
    broken: (text, max) => {
      const named = namedWord(text, max)
      return LINE_OR_TAB.test(named) || holdsInvisibleCharacter(named) || LONE_SURROGATE.test(named)
        ? { result: named }
        : undefined
    },
  },
  {
    name: "namedWord is a start of the word, its names read back",
    fix: "make namedWord (packages/core/src/domain/exec/blockEnv.ts) write only the word's own characters, each named as <U+XXXX>, and then …",
    broken: (text, max) => {
      const named = namedWord(text, max)
      const body = named.endsWith("…") ? named.slice(0, -1) : named
      return text.startsWith(readBack(body)) ? undefined : { result: named }
    },
  },
  {
    name: NAMED_IS_LONGEST_START,
    fix: "make namedWord (packages/core/src/domain/exec/blockEnv.ts) return the whole word named when it fits in max, else its longest start whose names fit in max, then …, never ending between a keycap's U+FE0F and its U+20E3: cut before the U+FE0F, or keep the keycap whole",
    broken: (text, max) => differs(namedWord(text, max), namedWithin(text, max)),
  },
]

/** A case that fails today, matched by what fails: the property, the text, the limit and the result. */
interface Exemption {
  readonly name: string
  readonly exempts: (failure: Failure) => boolean
  readonly reason: string
}

/**
 * A word cut after a keycap's U+FE0F and before its U+20E3, `1`, U+FE0F,
 * `…`: the U+FE0F is the only character in it a reader doesn't see.
 */
const endsInHalfKeycap = (result: string): boolean =>
  KEYCAP_CUT_BEFORE_ELLIPSIS.test(result) && !holdsInvisibleCharacter(result.slice(0, -2))

/**
 * The failures on the tree today. This list only shrinks: an entry is
 * removed when its case is fixed, and none is added without the reason it is
 * safe. An entry that exempts no failing case fails the test, so the list
 * can't go stale.
 */
const CUT_EXEMPTIONS: ReadonlyArray<Exemption> = [
  {
    name: "markedOneLineWithin at a max of 0",
    exempts: ({ property, max, result }) =>
      property === WITHIN_AT_MOST_MAX && max === 0 && result === "…",
    reason:
      "no caller passes a max below 1; markedOneLineWithin should return an empty string for a max of 0",
  },
  {
    name: "namedWord cuts a keycap after its U+FE0F, which it writes as it is",
    exempts: ({ property, result }) =>
      property === NAMED_WRITES_NOTHING_RAW && endsInHalfKeycap(result),
    reason:
      "namedWord's cut ends between a keycap's U+FE0F and its U+20E3; it should never end there: cut before the U+FE0F, or keep the keycap whole",
  },
  {
    name: "namedWord cuts a keycap after its U+FE0F, so it is not the longest start",
    exempts: ({ property, result, expected }) =>
      property === NAMED_IS_LONGEST_START &&
      expected !== undefined &&
      endsInHalfKeycap(result) &&
      `${result.slice(0, -2)}…` === expected,
    reason:
      "namedWord's cut ends between a keycap's U+FE0F and its U+20E3; it should never end there: cut before the U+FE0F, or keep the keycap whole",
  },
]

/** Every text at every limit that breaks `property`, once. */
const failuresOf = ({ name, broken }: Property): ReadonlyArray<Failure> =>
  TEXTS.flatMap((text) =>
    MAXES.flatMap((max) => {
      const mismatch = broken(text, max)
      return mismatch === undefined ? [] : [{ property: name, text, max, ...mismatch }]
    }),
  )

/** How many texts at how many limits each property is held to. */
const CASES = TEXTS.length * MAXES.length

/** The first of the failures a property has, as a reader reads them. */
const SHOWN = 4

describe("cutText, markedOneLineWithin and namedWord", () => {
  for (const property of PROPERTIES) {
    it(property.name, () => {
      const failing = failuresOf(property).filter(
        (failure) => !CUT_EXEMPTIONS.some((entry) => entry.exempts(failure)),
      )
      if (failing.length === 0) return
      const first = failing
        .slice(0, SHOWN)
        .map(({ text, max, result, expected }) => JSON.stringify({ text, max, result, expected }))
      throw new Error(
        `${failing.length} of ${CASES} cases fail: ${first.join(", ")}. To fix: ${property.fix}.`,
      )
    })
  }

  it("each exemption still exempts a failing case", () => {
    const failures = PROPERTIES.flatMap(failuresOf)
    for (const entry of CUT_EXEMPTIONS)
      if (!failures.some((failure) => entry.exempts(failure)))
        throw new Error(`remove this entry from CUT_EXEMPTIONS: ${entry.name} now passes`)
  })
})
