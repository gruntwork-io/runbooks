import { describe, it } from "bun:test"
import { cutText } from "./cut-text.ts"
import {
  holdsInvisibleCharacter,
  INVISIBLE_CHARACTER,
  markedOneLine,
  markedOneLineWithin,
} from "./document/invisible.ts"
import { namedWord } from "./domain/exec/blockEnv.ts"

const atom = (...codePoints: ReadonlyArray<number>): string => String.fromCodePoint(...codePoints)

/** The family and the flag are recommended emoji sequences, whose ZWJ and tag characters stay as written. */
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

const TEXTS: ReadonlyArray<string> = ATOMS.flatMap((first) => [
  first,
  ...ATOMS.flatMap((second) => [first + second, ...ATOMS.map((third) => first + second + third)]),
])

const MAXES: ReadonlyArray<number> = Array.from({ length: 15 }, (_, max) => max)

/** A lone surrogate, which no UTF-8 holds: with the `u` flag a whole character past U+FFFF is not a match. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u

const LINE_OR_TAB = /[\n\r\t]/

const KEYCAP_CUT_AFTER_SELECTOR = new RegExp(`[0-9#*]${atom(0xfe0f)}$`, "u")

interface Mismatch {
  readonly result: string
  readonly expected?: string
}

type Failure = Mismatch & {
  readonly property: string
  readonly text: string
  readonly max: number
}

const differs = (result: string, expected: string): Mismatch | undefined =>
  result === expected ? undefined : { result, expected }

const startOf = (text: string, max: number): string => {
  const length = Math.min(text.length, max)
  const parts =
    length > 0 &&
    length < text.length &&
    /[\uD800-\uDBFF]/.test(text.charAt(length - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(length))
  return text.slice(0, parts ? length - 1 : length)
}

/** A start ending between a keycap's U+FE0F and U+20E3 names the U+FE0F alone, longer than the keycap it cuts. */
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

const markedWithin = (text: string, max: number): string => {
  const whole = markedOneLine(text)
  if (whole.length <= max) return whole
  const start = longestStart(text, (candidate) => markedOneLine(candidate).length < max)
  return `${markedOneLine(start)}…`
}

const NAMED_CHARACTER = new RegExp(
  String.raw`\p{RGI_Emoji_ZWJ_Sequence}|\p{RGI_Emoji_Tag_Sequence}|(${INVISIBLE_CHARACTER.source}|[\uD800-\uDFFF]|[\t\n\r])`,
  "gv",
)

const displayed = (text: string): string =>
  text.replace(NAMED_CHARACTER, (matched: string, character: string | undefined) =>
    character === undefined
      ? matched
      : `<U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`,
  )

const readBack = (text: string): string =>
  text.replace(/<U\+([0-9A-F]{4,6})>/g, (_name, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  )

const namedWithin = (text: string, max: number): string => {
  const whole = displayed(text)
  if (whole.length <= max) return whole
  const start = longestStart(text, (candidate) => displayed(candidate).length <= max)
  return `${displayed(start)}…`
}

interface Property {
  readonly name: string
  readonly fix: string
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

interface Exemption {
  readonly name: string
  readonly exempts: (failure: Failure) => boolean
  readonly reason: string
}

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
]

const failuresOf = ({ name, broken }: Property): ReadonlyArray<Failure> =>
  TEXTS.flatMap((text) =>
    MAXES.flatMap((max) => {
      const mismatch = broken(text, max)
      return mismatch === undefined ? [] : [{ property: name, text, max, ...mismatch }]
    }),
  )

const CASES = TEXTS.length * MAXES.length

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
