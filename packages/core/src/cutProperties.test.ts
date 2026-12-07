import { describe, it } from "bun:test"
import { cutText } from "./cut-text.ts"
import { INVISIBLE_CHARACTER, markedOneLine, markedOneLineWithin } from "./document/invisible.ts"
import { namedWord } from "./domain/exec/blockEnv.ts"

// A runbook's text, cut to a limit for a message, a label or a tooltip, is
// cut by UTF-16 code units, and the cut must not leave half a character, a
// mark that names nothing or a character a reader doesn't see written as it
// is. Hand-picked texts miss the places where those meet, such as a keycap
// (a digit, U+FE0F, U+20E3) cut after its U+FE0F, so this test holds
// `cutText`, `markedOneLineWithin` and `namedWord` to their contracts over
// every text of one, two or three of the characters that break them, at
// every limit from 0 to 14, a limit shorter than most marks.

/** A character, or the few that make one, from its code points. */
const atom = (...codePoints: ReadonlyArray<number>): string => String.fromCodePoint(...codePoints)

/**
 * The pieces a text is made of: a letter, a letter with a mark, an emoji
 * (two code units), a family joined by ZWJ (eight), a keycap, a `#` with its
 * emoji selector, a bidi override, a zero-width space, a line break, a tab,
 * each half of a surrogate pair alone, and a backtick.
 */
const ATOMS: ReadonlyArray<string> = [
  "a",
  atom(0xe9),
  atom(0x1f600),
  atom(0x1f469, 0x200d, 0x1f469, 0x200d, 0x1f467),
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

/** A digit, `#` or `*` and its U+FE0F, last: a keycap cut before its U+20E3. */
const KEYCAP_CUT_AFTER_SELECTOR = new RegExp(`[0-9#*]${atom(0xfe0f)}$`, "u")

/** The same, then the `…` a cut word ends in. */
const KEYCAP_CUT_BEFORE_ELLIPSIS = new RegExp(`[0-9#*]${atom(0xfe0f)}…$`, "u")

/** A case a property fails: the text, the limit, and what the function gave. */
interface Failure {
  readonly property: string
  readonly text: string
  readonly max: number
  readonly result: string
}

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

/** The longest start of `text` (whole code points) that `markedOneLine` writes in at most `room` characters, and that doesn't end between a keycap's U+FE0F and its U+20E3. */
const longestStartWithin = (text: string, room: number): string => {
  const characters = Array.from(text)
  for (let length = characters.length; length >= 0; length--) {
    const start = characters.slice(0, length).join("")
    const partsKeycap =
      KEYCAP_CUT_AFTER_SELECTOR.test(start) && text.slice(start.length).startsWith(atom(0x20e3))
    if (markedOneLine(start).length <= room && !partsKeycap) return start
  }
  return ""
}

/** A property of one of the three functions: its name, the fix when it fails, and what it finds wrong with a result. */
interface Property {
  readonly name: string
  /** What to change, in a failure's words. */
  readonly fix: string
  /** The result when it breaks the property for `text` and `max`, and nothing when it holds. */
  readonly broken: (text: string, max: number) => string | undefined
}

const PROPERTIES: ReadonlyArray<Property> = [
  {
    name: "cutText is the start of the text",
    fix: "make cutText (packages/core/src/cut-text.ts) return the text's exact start, never splitting a surrogate pair",
    broken: (text, max) => {
      const cut = cutText(text, max)
      return cut === startOf(text, max) ? undefined : cut
    },
  },
  {
    name: "markedOneLineWithin is at most max characters",
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) return at most max characters, whatever the max",
    broken: (text, max) => {
      const within = markedOneLineWithin(text, max)
      return within.length > max ? within : undefined
    },
  },
  {
    name: "markedOneLineWithin writes no line break, tab, invisible character or lone surrogate as it is",
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) mark each line break, tab, invisible character and lone surrogate it keeps, and never cut a mark",
    broken: (text, max) => {
      const within = markedOneLineWithin(text, max)
      return /[\n\r\t]/.test(within) ||
        INVISIBLE_CHARACTER.test(within) ||
        LONE_SURROGATE.test(within)
        ? within
        : undefined
    },
  },
  {
    name: "markedOneLineWithin is markedOneLine when that fits",
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) return markedOneLine(text) whole when it fits in max",
    broken: (text, max) => {
      const whole = markedOneLine(text)
      const within = markedOneLineWithin(text, max)
      return whole.length <= max && within !== whole ? within : undefined
    },
  },
  {
    name: "markedOneLineWithin ends a cut text after its longest start that fits",
    fix: "make markedOneLineWithin (packages/core/src/document/invisible.ts) keep the longest start whose marks fit before its …, a keycap whole or not at all",
    broken: (text, max) => {
      const within = markedOneLineWithin(text, max)
      if (!within.endsWith("…") || max < 2) return undefined
      const kept = markedOneLine(longestStartWithin(text, max - 1)).length
      return kept > within.length - 1 ? within : undefined
    },
  },
  {
    name: "namedWord is at most max plus one characters",
    fix: "make namedWord (packages/core/src/domain/exec/blockEnv.ts) return at most max characters and the …",
    broken: (text, max) => {
      const named = namedWord(text, max)
      return named.length > max + 1 ? named : undefined
    },
  },
  {
    name: "namedWord writes no invisible character or lone surrogate as it is",
    fix: "make namedWord (packages/core/src/domain/exec/blockEnv.ts) name each invisible character and lone surrogate it keeps, and keep a keycap whole or drop it whole",
    broken: (text, max) => {
      const named = namedWord(text, max)
      return INVISIBLE_CHARACTER.test(named) || LONE_SURROGATE.test(named) ? named : undefined
    },
  },
]

/** A case that fails today, matched by what fails: the property, the text, the limit and the result. */
interface Exemption {
  readonly name: string
  readonly exempts: (failure: Failure) => boolean
  readonly reason: string
}

/**
 * A word cut after a keycap's U+FE0F and before its U+20E3, `1`, U+FE0F, `…`: the
 * U+FE0F is the only character in it a reader doesn't see.
 */
const endsInHalfKeycap = (result: string): boolean =>
  KEYCAP_CUT_BEFORE_ELLIPSIS.test(result) && !INVISIBLE_CHARACTER.test(result.slice(0, -2))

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
      property === "markedOneLineWithin is at most max characters" && max === 0 && result === "…",
    reason:
      "no caller passes a max below 1; markedOneLineWithin should return an empty string for a max of 0",
  },
  {
    name: "namedWord cuts a keycap after its U+FE0F",
    exempts: ({ property, result }) =>
      property === "namedWord writes no invisible character or lone surrogate as it is" &&
      endsInHalfKeycap(result),
    reason: "namedWord's cut splits a keycap sequence; it should keep or drop the keycap whole",
  },
]

/** Every property of every text at every limit that fails, once. */
const FAILURES: ReadonlyArray<Failure> = TEXTS.flatMap((text) =>
  MAXES.flatMap((max) =>
    PROPERTIES.flatMap(({ name, broken }) => {
      const result = broken(text, max)
      return result === undefined ? [] : [{ property: name, text, max, result }]
    }),
  ),
)

/** How many texts at how many limits each property is held to. */
const CASES = TEXTS.length * MAXES.length

/** The first of the failures a property has, as a reader reads them. */
const SHOWN = 4

describe("cutText, markedOneLineWithin and namedWord", () => {
  for (const { name, fix } of PROPERTIES) {
    it(name, () => {
      const failing = FAILURES.filter(
        (failure) =>
          failure.property === name && !CUT_EXEMPTIONS.some((entry) => entry.exempts(failure)),
      )
      if (failing.length === 0) return
      const first = failing
        .slice(0, SHOWN)
        .map(({ text, max, result }) => JSON.stringify({ text, max, result }))
      throw new Error(
        `${failing.length} of ${CASES} cases fail: ${first.join(", ")}. To fix: ${fix}.`,
      )
    })
  }

  it("each exemption still exempts a failing case", () => {
    for (const entry of CUT_EXEMPTIONS)
      if (!FAILURES.some((failure) => entry.exempts(failure)))
        throw new Error(`remove this entry from CUT_EXEMPTIONS: ${entry.name} now passes`)
  })
})
