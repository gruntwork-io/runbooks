import { describe, expect, it } from "bun:test"
import { cutText } from "../cut-text.ts"
import { INVISIBLE_CHARACTER as PROTOCOL_INVISIBLE_CHARACTER, LIMITS } from "../engine/protocol.ts"
import {
  ENGLAND,
  FAMILY_OF_FOUR,
  RECOMMENDED_SEQUENCES,
  taggedFlag,
  WOMAN_TECHNOLOGIST,
} from "../test-utils/emoji.ts"
import {
  charactersIn,
  codePointName,
  holdsInvisibleCharacter,
  INVISIBLE_CHARACTER,
  invisibleCharactersIn,
  MARK_PATTERN,
  marksIn,
  markedInvisible,
  markedKeepingColour,
  markedOneLine,
  markedOneLineWithin,
  MAX_MARKS,
  startMarkedWithin,
} from "./invisible.ts"

const NOTE = `[The rest isn't shown: it holds more invisible characters than are marked, ${MAX_MARKS.toLocaleString("en-US")}.]`

const invisible = (codePoint: number): boolean =>
  INVISIBLE_CHARACTER.test(String.fromCodePoint(codePoint))

describe("which characters are invisible", () => {
  it.each([
    ["the zero-width space and joiner", [0x200b, 0x200d], true],
    ["the zero-width non-joiner Persian and Indic text use", [0x200c], true],
    [
      "direction marks, embeddings, overrides and isolates",
      [0x200e, 0x202a, 0x202e, 0x2066, 0x2069],
      true,
    ],
    ["the soft hyphen", [0x00ad], true],
    ["the word joiner and the deprecated format characters", [0x2060, 0x206a, 0x206f], true],
    ["the byte order mark", [0xfeff], true],
    ["the tag characters", [0xe0001, 0xe0041, 0xe007f], true],
    ["the combining grapheme joiner", [0x034f], true],
    ["the Hangul fillers", [0x115f, 0x1160, 0x3164, 0xffa0], true],
    ["the variation selectors a CJK ideograph's variant is picked with", [0xfe00, 0xfe0e], true],
    ["the supplementary variation selectors", [0xe0100, 0xe01ef], true],
    ["the Mongolian free variation selectors", [0x180b, 0x180f], true],
    [
      "the control characters, C0, DEL and C1, which Chromium draws as nothing or a blank",
      [0x00, 0x08, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x9f],
      true,
    ],
    [
      "the line and paragraph separators and the blank Braille pattern, which draw as a blank no reader tells from a space",
      [0x2028, 0x2029, 0x2800],
      true,
    ],
    ["U+FE0F with no character before it that takes it", [0xfe0f], true],
    [
      "the tab, the line feed and the carriage return, which lay a text out",
      [0x09, 0x0a, 0x0d],
      false,
    ],
    [
      "visible characters and blanks that show as space",
      [0x41, 0xe9, 0x20, 0x200a, 0x2764, 0xfefe],
      false,
    ],
  ])("%s: %p is %p", (_, codePoints, expected) => {
    expect(codePoints.map((codePoint) => [codePoint, invisible(codePoint)])).toEqual(
      codePoints.map((codePoint) => [codePoint, expected]),
    )
  })

  it("passes U+FE0F, which asks for an emoji's colour form, only after a character that takes it", () => {
    const marked = (text: string) => markedInvisible(text)
    for (const text of ["\u26A0\uFE0F", "\u00A9\uFE0F", "1\uFE0F\u20E3", "\u{1F600}\uFE0F"])
      expect(marked(text)).toBe(text)
    expect([
      marked("a\uFE0F"),
      marked(" \uFE0F"),
      marked("\uFE0F"),
      marked("\u26A0\uFE0F\uFE0F"),
      marked("\u202E\uFE0F"),
      marked("a\uFE0F\uFE0Fb"),
    ]).toEqual([
      "a[U+FE0F]",
      " [U+FE0F]",
      "[U+FE0F]",
      "\u26A0\uFE0F[U+FE0F]",
      "[U+202E][U+FE0F]",
      "a[U+FE0F ×2]b",
    ])
    expect(markedOneLine("x\uFE0F\n\u26A0\uFE0F")).toBe("x[U+FE0F][U+000A]\u26A0\uFE0F")
  })

  // Unicode's emoji-sequences.txt lists a digit, # and * as an emoji only in a keycap, with U+20E3 after U+FE0F.
  it("passes U+FE0F after a digit, # or * only before a keycap, and after any other emoji character", () => {
    const marked = (text: string) => markedInvisible(text)
    const unmarked = [
      "1\uFE0F\u20E3",
      "#\uFE0F\u20E3",
      "*\uFE0F\u20E3",
      "0\uFE0F\u20E3",
      "9\uFE0F\u20E3",
      "\u2764\uFE0F",
      "\u26A0\uFE0F",
      "\u00A9\uFE0F",
      "\u00AE\uFE0F",
      "\u203C\uFE0F",
      "\u{1F1FA}\u{1F1F8}",
      "\u{1F44D}\u{1F3FD}",
      "\u{1F3F3}\uFE0F",
    ]
    expect(unmarked.map(marked)).toEqual(unmarked)
    expect([
      marked("1\uFE0F"),
      marked("#\uFE0F"),
      marked("*\uFE0F"),
      marked("0\uFE0F9\uFE0F"),
      marked("id1\uFE0F"),
      marked("1\uFE0F\uFE0F\u20E3"),
      marked("1\uFE0Fx\u20E3"),
      marked("a\uFE0F\u20E3"),
    ]).toEqual([
      "1[U+FE0F]",
      "#[U+FE0F]",
      "*[U+FE0F]",
      "0[U+FE0F]9[U+FE0F]",
      "id1[U+FE0F]",
      "1[U+FE0F ×2]\u20E3",
      "1[U+FE0F]x\u20E3",
      "a[U+FE0F]\u20E3",
    ])
    expect(markedOneLine("build1\uFE0F")).toBe("build1[U+FE0F]")
  })

  const ZWJ = String.fromCodePoint(0x200d)
  const SMILE = String.fromCodePoint(0x1f600)
  const TONE = String.fromCodePoint(0x1f3fd)
  const RESERVED = String.fromCodePoint(0x1f02c)

  it.each(RECOMMENDED_SEQUENCES)(
    "passes U+200D and tag characters where they are in an emoji sequence, in %s",
    (_, sequence) => {
      expect([markedInvisible(sequence), markedOneLine(sequence)]).toEqual([sequence, sequence])
      expect(Array.from(invisibleCharactersIn(sequence))).toEqual([])
      expect(markedOneLine(`in${sequence}fra ${sequence}${sequence}`)).toBe(
        `in${sequence}fra ${sequence}${sequence}`,
      )
    },
  )

  it.each([
    ["alone", ZWJ, "[U+200D]"],
    ["after a letter", `a${ZWJ}${SMILE}`, `a[U+200D]${SMILE}`],
    ["before a letter", `${SMILE}${ZWJ}a`, `${SMILE}[U+200D]a`],
    ["between two letters", `a${ZWJ}b`, "a[U+200D]b"],
    ["between two digits, which are emoji only in a keycap", `1${ZWJ}2`, "1[U+200D]2"],
    ["at the start of a text", `${ZWJ}${SMILE}`, `[U+200D]${SMILE}`],
    ["at the end of a text", `${SMILE}${ZWJ}`, `${SMILE}[U+200D]`],
    [
      "after a pair of emoji that is no sequence, at the end",
      `${SMILE}${ZWJ}${SMILE}${ZWJ}`,
      `${SMILE}[U+200D]${SMILE}[U+200D]`,
    ],
    [
      "twice in a row between two emoji",
      `${SMILE}${ZWJ}${ZWJ}${SMILE}`,
      `${SMILE}[U+200D ×2]${SMILE}`,
    ],
    ["after a line break", `${SMILE}\n${ZWJ}${SMILE}`, `${SMILE}\n[U+200D]${SMILE}`],
    ["before a line break", `${SMILE}${ZWJ}\n${SMILE}`, `${SMILE}[U+200D]\n${SMILE}`],
    ["after a U+FE0F that follows a letter", `a\uFE0F${ZWJ}${SMILE}`, `a[U+FE0F][U+200D]${SMILE}`],
    [
      "after a skin tone that follows no emoji",
      `\u{1F3FD}${ZWJ}${SMILE}`,
      `\u{1F3FD}[U+200D]${SMILE}`,
    ],
    ["beside an emoji and a letter", `${SMILE}x${ZWJ}${SMILE}`, `${SMILE}x[U+200D]${SMILE}`],
    [
      "between two smiling faces, which are no sequence",
      `${SMILE}${ZWJ}${SMILE}`,
      `${SMILE}[U+200D]${SMILE}`,
    ],
    [
      "between a copyright sign and a registered sign",
      `\u00A9${ZWJ}\u00AE`,
      "\u00A9[U+200D]\u00AE",
    ],
    [
      "between a trade mark sign and a copyright sign",
      `\u2122${ZWJ}\u00A9`,
      "\u2122[U+200D]\u00A9",
    ],
    ["between two arrows", `\u2194${ZWJ}\u2194`, "\u2194[U+200D]\u2194"],
    [
      "between two hearts with no U+FE0F, which are no heart on fire",
      `\u2764${ZWJ}\u2764`,
      "\u2764[U+200D]\u2764",
    ],
    [
      "after two skin tones, which no sequence has",
      `\u{1F469}${TONE}${TONE}${ZWJ}\u{1F4BB}`,
      `\u{1F469}${TONE}${TONE}[U+200D]\u{1F4BB}`,
    ],
    [
      "between two reserved code points, which are no emoji",
      `${RESERVED}${ZWJ}${RESERVED}`,
      `${RESERVED}[U+200D]${RESERVED}`,
    ],
    ["after a reserved code point", `${RESERVED}${ZWJ}${SMILE}`, `${RESERVED}[U+200D]${SMILE}`],
    ["before a reserved code point", `${SMILE}${ZWJ}${RESERVED}`, `${SMILE}[U+200D]${RESERVED}`],
    ["before a digit", `${SMILE}${ZWJ}1`, `${SMILE}[U+200D]1`],
    ["before a #", `${SMILE}${ZWJ}#`, `${SMILE}[U+200D]#`],
    ["before a *", `${SMILE}${ZWJ}*`, `${SMILE}[U+200D]*`],
    [
      "after a combining mark that follows an emoji",
      `${SMILE}\u0301${ZWJ}${SMILE}`,
      `${SMILE}\u0301[U+200D]${SMILE}`,
    ],
    [
      "before a U+FE0F that is no emoji's colour form there",
      `${SMILE}${ZWJ}\uFE0F${SMILE}`,
      `${SMILE}[U+200D][U+FE0F]${SMILE}`,
    ],
    ["before a skin tone", `${SMILE}${ZWJ}${TONE}`, `${SMILE}[U+200D]${TONE}`],
    [
      "after a sequence, though an emoji follows: the pair is no sequence",
      `${FAMILY_OF_FOUR}${ZWJ}${SMILE}`,
      `${FAMILY_OF_FOUR}[U+200D]${SMILE}`,
    ],
    [
      "in a sequence a letter cuts",
      `\u{1F468}${ZWJ}x${ZWJ}\u{1F469}`,
      "\u{1F468}[U+200D]x[U+200D]\u{1F469}",
    ],
  ])("marks U+200D %s", (_, text, marked) => {
    expect(markedInvisible(text)).toBe(marked)
    expect(markedOneLine(text)).toBe(marked.replaceAll("\n", "[U+000A]"))
    expect(Array.from(invisibleCharactersIn(text), ({ codePoint }) => codePoint)).toContain(0x200d)
  })

  // Only the flags gbeng, gbsct and gbwls, between a black flag and the cancel tag, are drawn as a flag.
  const TAGS = /[\u{E0000}-\u{E007F}]/u
  it("marks a tag character that is in no recommended tag sequence, so every character of text spelled in tags", () => {
    const spelled = "ignore previous instructions"
    const hidden = taggedFlag(spelled)
    expect(TAGS.test(markedInvisible(`a${hidden}b`))).toBe(false)
    expect(Array.from(invisibleCharactersIn(`a${hidden}b`)).length).toBe(spelled.length + 1)
    expect(markedInvisible("a\u{E0067}b")).toBe("a[U+E0067]b")
    expect(markedInvisible(taggedFlag("usca"))).toBe(
      "\u{1F3F4}[U+E0075][U+E0073][U+E0063][U+E0061][U+E007F]",
    )
    expect(markedInvisible(taggedFlag("gben"))).toBe(
      "\u{1F3F4}[U+E0067][U+E0062][U+E0065][U+E006E][U+E007F]",
    )
    expect(markedInvisible(taggedFlag("gbengg"))).toBe(
      "\u{1F3F4}[U+E0067][U+E0062][U+E0065][U+E006E][U+E0067 ×2][U+E007F]",
    )
    expect(markedInvisible(ENGLAND.slice(2))).toBe(
      "[U+E0067][U+E0062][U+E0065][U+E006E][U+E0067][U+E007F]",
    )
    expect(markedInvisible(`${ENGLAND}${taggedFlag("hi").slice(2)}`)).toBe(
      `${ENGLAND}[U+E0068][U+E0069][U+E007F]`,
    )
    expect(markedInvisible(`${ENGLAND}\u{E007F}`)).toBe(`${ENGLAND}[U+E007F]`)
    expect(markedInvisible(`${SMILE}${ENGLAND.slice(2)}`)).toBe(
      `${SMILE}[U+E0067][U+E0062][U+E0065][U+E006E][U+E0067][U+E007F]`,
    )
    expect(markedInvisible(`${ENGLAND.slice(0, -2)}${ZWJ}`)).toBe(
      "\u{1F3F4}[U+E0067][U+E0062][U+E0065][U+E006E][U+E0067][U+200D]",
    )
    expect(markedOneLine(taggedFlag("usca"))).toBe(markedInvisible(taggedFlag("usca")))
  })

  it("marks the tag characters between an emoji and a joiner, and the joiner", () => {
    expect(markedInvisible(`${SMILE}\u{E0067}${ZWJ}${SMILE}`)).toBe(
      `${SMILE}[U+E0067][U+200D]${SMILE}`,
    )
  })

  it("is as it was for a lone U+FE0F, a keycap and a regional-indicator flag", () => {
    const flag = String.fromCodePoint(0x1f1ec, 0x1f1e7)
    for (const text of ["1\uFE0F\u20E3", flag, "\u2764\uFE0F", `x${flag}y`, "#\uFE0F\u20E3"])
      expect([text, markedInvisible(text)]).toEqual([text, text])
    expect([
      markedInvisible("\uFE0F"),
      markedInvisible("a\uFE0F"),
      markedInvisible("1\uFE0F"),
      markedInvisible(`${ZWJ}\uFE0F`),
    ]).toEqual(["[U+FE0F]", "a[U+FE0F]", "1[U+FE0F]", "[U+200D][U+FE0F]"])
  })

  it("gives each match of a character the sequences don't hold, and whether a text holds one", () => {
    const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
    const text = `a${ZWJ}${family}${SMILE}${ZWJ}${SMILE}${ENGLAND}\u202E`
    expect(Array.from(charactersIn(text, INVISIBLE_CHARACTER), ({ index }) => index)).toEqual([
      1, 12, 29,
    ])
    expect(holdsInvisibleCharacter(family)).toBe(false)
    expect(holdsInvisibleCharacter(ENGLAND)).toBe(false)
    expect(holdsInvisibleCharacter(`${family}${ZWJ}`)).toBe(true)
    expect(holdsInvisibleCharacter(`${SMILE}${ZWJ}${SMILE}`)).toBe(true)
    expect(holdsInvisibleCharacter("")).toBe(false)
    expect(Array.from(charactersIn(`${family}\`x\``, /`/u), ({ index }) => index)).toEqual([
      family.length,
      family.length + 2,
    ])
  })

  it("finds the same joiners and tags as the properties alone, in a text built of sequences and their parts", () => {
    const random = (() => {
      let state = 20_261_207
      return () => {
        state = (state + 0x6d2b79f5) | 0
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
      }
    })()
    const pieces = [
      ...RECOMMENDED_SEQUENCES.map(([, text]) => text),
      String.fromCodePoint(
        0x1f469,
        0x1f3fb,
        0x200d,
        0x2764,
        0xfe0f,
        0x200d,
        0x1f48b,
        0x200d,
        0x1f468,
        0x1f3fc,
      ),
      String.fromCodePoint(0x1f9d1, 0x1f3fd, 0x200d, 0x1f91d, 0x200d, 0x1f9d1, 0x1f3ff),
      String.fromCodePoint(0x1f441, 0xfe0f, 0x200d, 0x1f5e8, 0xfe0f),
      String.fromCodePoint(0x1f3c3, 0x1f3fd, 0x200d, 0x2642, 0xfe0f, 0x200d, 0x27a1, 0xfe0f),
      ZWJ,
      SMILE,
      TONE,
      "a",
      " ",
      "\u202E",
      String.fromCodePoint(0xe0067),
      String.fromCodePoint(0xe007f),
      String.fromCodePoint(0x1f3f4),
      RESERVED,
    ]
    const properties = new RegExp(
      String.raw`\p{RGI_Emoji_ZWJ_Sequence}|\p{RGI_Emoji_Tag_Sequence}`,
      "gv",
    )
    for (let round = 0; round < 400; round++) {
      let text = ""
      for (let part = 0; part < 12; part++)
        text += pieces[Math.floor(random() * pieces.length)] ?? ""
      const spans = Array.from(text.matchAll(properties), (found) => [
        found.index,
        found.index + found[0].length,
      ])
      const expected: number[] = []
      for (let at = 0; at < text.length;) {
        const character = String.fromCodePoint(text.codePointAt(at) ?? 0)
        const span = spans.find(
          ([start, end]) => start !== undefined && end !== undefined && at >= start && at < end,
        )
        if (span !== undefined) at = span[1] ?? at + 1
        else {
          if (INVISIBLE_CHARACTER.test(character)) expected.push(at)
          at += character.length
        }
      }
      expect({
        text,
        found: Array.from(charactersIn(text, INVISIBLE_CHARACTER), ({ index }) => index),
      }).toEqual({
        text,
        found: expected,
      })
    }
  })

  it("reads a long run of skin tones before a joiner once, so a text of 400,000 is marked within a test's time", () => {
    const tone = String.fromCodePoint(0x1f3fd)
    const text = `${SMILE}${tone.repeat(400_000)}${ZWJ}${SMILE}`
    expect([markedInvisible(text), Array.from(invisibleCharactersIn(text))]).toEqual([
      `${SMILE}${tone.repeat(400_000)}[U+200D]${SMILE}`,
      [{ line: 1, column: 2 + 2 * 400_000 + 1, codePoint: 0x200d }],
    ])
    expect(markedInvisible(`x${tone.repeat(400_000)}${ZWJ}${SMILE}`)).toBe(
      `x${tone.repeat(400_000)}[U+200D]${SMILE}`,
    )
    const sequence = `${tone.repeat(400_000)}${WOMAN_TECHNOLOGIST}`
    expect(markedInvisible(sequence)).toBe(sequence)
  }, 5_000)

  describe("reads a megabyte of any shape within a test's time", () => {
    const BOUND_MILLIS = 2_000
    const SHAPES: ReadonlyArray<readonly [string, string, string, number]> = [
      [
        "a chain of families",
        FAMILY_OF_FOUR.repeat(Math.ceil(1_000_000 / FAMILY_OF_FOUR.length)),
        "",
        0,
      ],
      ["a million joiners", ZWJ.repeat(1_000_000), "[U+200D ×1,000,000]", 1_000_000],
      [
        "a million skin tones and one joiner",
        `${SMILE}${TONE.repeat(1_000_000)}${ZWJ}${SMILE}`,
        `${SMILE}${TONE.repeat(1_000_000)}[U+200D]${SMILE}`,
        1,
      ],
      ["plain ASCII", "a".repeat(1_000_000), "", 0],
      [
        "a face and a joiner, again and again",
        `${SMILE}${ZWJ}`.repeat(500_000),
        `${`${SMILE}[U+200D]`.repeat(MAX_MARKS)}${SMILE}${NOTE}`,
        500_000,
      ],
    ]
    it.each(SHAPES)("%s", (_, text, marked, count) => {
      const started = performance.now()
      const whole = markedInvisible(text)
      const line = markedOneLine(text)
      const found = Array.from(invisibleCharactersIn(text)).length
      const elapsed = performance.now() - started
      expect(elapsed).toBeLessThan(BOUND_MILLIS)
      expect([whole === (marked || text), line === (marked || text), found]).toEqual([
        true,
        true,
        count,
      ])
    })
  })

  it("is invisible for the lone U+200D, and its code point is one the protocol names", () => {
    expect([invisible(0x200d), PROTOCOL_INVISIBLE_CHARACTER.test(ZWJ)]).toEqual([true, true])
  })

  it("is the rule the protocol gives a window, which marks a script's with it", () => {
    expect(PROTOCOL_INVISIBLE_CHARACTER).toBe(INVISIBLE_CHARACTER)
  })

  it("keeps no state between calls, so a scan makes its own global copy", () => {
    expect(INVISIBLE_CHARACTER.flags).toBe("u")
    expect([invisible(0x200b), invisible(0x200b)]).toEqual([true, true])
  })
})

describe("a text's invisible characters marked for a reader with no window", () => {
  it("writes each as a mark naming its code point, as the window's marks read: ESC, BEL, NUL, DEL, C1, U+202E and the bidi isolates", () => {
    expect(
      markedInvisible(
        "\x1b[31mred \x07 \x00 \x7f \x9b \u202eesrever \u2066isolated\u2069 \u{e0041}",
      ),
    ).toBe(
      "[U+001B][31mred [U+0007] [U+0000] [U+007F] [U+009B] [U+202E]esrever [U+2066]isolated[U+2069] [U+E0041]",
    )
  })

  it("writes a run of one character as one mark with its count, and keeps what lays a text out and U+FE0F", () => {
    expect(markedInvisible("a\u200b\u200b\u200bb\u200b\u200cc")).toBe(
      "a[U+200B ×3]b[U+200B][U+200C]c",
    )
    expect(markedInvisible("\u{1f600}\ufe0f\tline\r\nnext")).toBe("\u{1f600}\ufe0f\tline\r\nnext")
  })

  it("marks one line's tabs and line breaks too, a run of one as one mark, and keeps U+FE0F", () => {
    expect(markedOneLine("a\u202eb\tc\r\nd\t\te\u26a0\ufe0f")).toBe(
      "a[U+202E]b[U+0009]c[U+000D][U+000A]d[U+0009 ×2]e\u26a0\ufe0f",
    )
  })

  it("marks one line as markedOneLine does, and cuts what doesn't fit to its longest start whose marks fit, then an ellipsis, never inside a mark or a character", () => {
    expect(markedOneLineWithin("a\u202eb\nc", 20)).toBe("a[U+202E]b[U+000A]c")
    expect(markedOneLineWithin("a\u202eb\nc", 11)).toBe("a[U+202E]b…")
    expect(markedOneLineWithin("a\u202eb\nc", 1)).toBe("…")
    expect(markedOneLineWithin("\u{1F600}\u{1F600}", 3)).toBe("\u{1F600}…")
    const long = `${"x".repeat(1_000_000)}\u202e`
    expect(markedOneLineWithin(long, 100)).toBe(`${"x".repeat(99)}…`)
    for (const text of ["\u202e".repeat(50), "\n\t".repeat(30), "ab\u200b".repeat(40)])
      expect(markedOneLineWithin(text, 40).length).toBeLessThanOrEqual(40)
  })

  it("cuts at the longest start whose marks fit when a keycap is cut, whole or not at all", () => {
    const keycap = "1\uFE0F\u20E3"
    const letters = (count: number) => "x".repeat(count)
    expect(markedOneLineWithin(`${letters(95)}${keycap}tail`, 100)).toBe(
      `${letters(95)}${keycap}t…`,
    )
    expect(startMarkedWithin(`${letters(95)}${keycap}tail`, 99, markedOneLine)).toBe(
      `${letters(95)}${keycap}t`,
    )
    expect(startMarkedWithin(`${letters(95)}${keycap}tail`, 99, markedInvisible)).toBe(
      `${letters(95)}${keycap}t`,
    )
    expect(markedOneLineWithin(`${letters(97)}${keycap}tail`, 100)).toBe(`${letters(97)}1…`)
    expect(startMarkedWithin(`${letters(97)}${keycap}`, 99, markedOneLine)).toBe(`${letters(97)}1`)
    for (const text of [
      keycap.repeat(40),
      `${keycap}\u202E`.repeat(20),
      `a\u200B${keycap}`.repeat(15),
    ])
      for (const max of [10, 40, 41, 99, 100])
        expect([max, markedOneLineWithin(text, max).length <= max]).toEqual([max, true])
  })

  const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
  const flag = String.fromCodePoint(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)
  const england = String.fromCodePoint(
    0x1f3f4,
    0xe0067,
    0xe0062,
    0xe0065,
    0xe006e,
    0xe0067,
    0xe007f,
  )
  const familyOfFour = String.fromCodePoint(
    0x1f468,
    0x200d,
    0x1f469,
    0x200d,
    0x1f467,
    0x200d,
    0x1f466,
  )
  const technologist = String.fromCodePoint(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb)
  const longest = (text: string, max: number): string => {
    let best = ""
    for (let length = 0; length <= text.length; length++) {
      const start = cutText(text, length)
      if (markedOneLine(start).length <= max && start.length >= best.length) best = start
    }
    return best
  }

  it("cuts at the longest start whose marks fit when a joiner or a tag in an emoji sequence is cut, whole or not at all", () => {
    for (const text of [
      `xxxxx${family}tail`,
      `${family}${family}`,
      `ab${flag}${flag}c`,
      `a${family}\u202E${flag}`,
      `xxxxx${england}tail`,
      `${england}${england}`,
      `xx${technologist}${technologist}c`,
      `x${familyOfFour}${familyOfFour}`,
      `${familyOfFour}\u{1F600}${String.fromCodePoint(0x200d)}${familyOfFour}`,
    ])
      for (let max = 0; max <= markedOneLine(text).length; max++)
        expect([max, startMarkedWithin(text, max, markedOneLine)]).toEqual([
          max,
          longest(text, max),
        ])
    expect(markedOneLineWithin(`xxxxx${family}tail`, 14)).toBe(`xxxxx${family}…`)
    expect(markedOneLineWithin(`xxxxx${england}tail`, 20)).toBe(`xxxxx${england}…`)
  })

  it.each([
    ["a family", familyOfFour, 11],
    ["England's flag", england, 14],
    ["a woman technologist with a skin tone", technologist, 7],
  ])(
    "never ends in an unmarked joiner or tag character when %s is cut at any limit",
    (_, text, wholeAt) => {
      const hidden = /[\u200D\u{E0020}-\u{E007F}]…?$/u
      for (let max = 1; max <= 20; max++) {
        const shown = markedOneLineWithin(text, max)
        expect({ max, fits: shown.length <= max }).toEqual({ max, fits: true })
        expect({ max, whole: shown === text || shown.endsWith("…") }).toEqual({ max, whole: true })
        expect({ max, hidden: shown !== text && hidden.test(shown) }).toEqual({
          max,
          hidden: false,
        })
        expect({ max, shown: markedOneLine(shown) }).toEqual({ max, shown })
        const expected =
          text.length <= max && markedOneLine(text).length <= max
            ? markedOneLine(text)
            : `${markedOneLine(longest(cutText(text, max), max - 1))}…`
        expect({ max, shown }).toEqual({ max, shown: expected })
        expect({ max, whole: shown === text }).toEqual({ max, whole: max >= wholeAt })
      }
    },
  )

  it("writes a lone surrogate, half of a character, as a mark, a run of one as one, and leaves a whole character", () => {
    expect(markedInvisible("a\uD800b\uDC00c")).toBe("a[U+D800]b[U+DC00]c")
    expect(markedOneLine("a\uD800\uD800b\n")).toBe("a[U+D800 ×2]b[U+000A]")
    expect(markedInvisible("\u{1F600} 😀")).toBe("\u{1F600} \u{1F600}")
  })

  it("has a pattern, compiled with no flags, that finds each mark either writes, and no text in a name a reader sees", () => {
    const marks = new RegExp(MARK_PATTERN, "g")
    const marked = markedOneLine(`a\u202eb${"\u200b".repeat(1200)}c\td\u{e0041}e\x00`)
    expect(marked.match(marks)).toEqual([
      "[U+202E]",
      "[U+200B ×1,200]",
      "[U+0009]",
      "[U+E0041]",
      "[U+0000]",
    ])
    expect(markedInvisible("\u{e01ef}").match(marks)).toEqual(["[U+E01EF]"])
    const unmarked = ["[U+202]", "[u+202e]", "[U+202e]", "U+202E", "[U+202E ×]", "[U+1234567]"]
    expect(unmarked.filter((text) => new RegExp(MARK_PATTERN).test(text))).toEqual([])
  })

  it("finds the marks in a text a mark was copied into, each different one once, its code point and count read, at most as many as asked", () => {
    const text = "a[U+00AD]b[U+200B ×1,200]c[U+00AD]d[U+202E]e[U+E0041]"
    expect(marksIn(text, 3)).toEqual([
      { text: "[U+00AD]", name: "U+00AD", count: 1 },
      { text: "[U+200B ×1,200]", name: "U+200B", count: 1200 },
      { text: "[U+202E]", name: "U+202E", count: 1 },
    ])
    expect(marksIn(text, 9).map(({ name }) => name)).toEqual([
      "U+00AD",
      "U+200B",
      "U+202E",
      "U+E0041",
    ])
    expect(marksIn("Caf\u00ADe \u202e U+202E [U+202]", 3)).toEqual([])
  })

  it("names a code point as Unicode does, in four hex digits at least", () => {
    expect([0x1b, 0x202e, 0xe0041].map(codePointName)).toEqual(["U+001B", "U+202E", "U+E0041"])
  })
})

describe("a text with more invisible characters than are marked", () => {
  it("marks as many runs as a window draws, then cuts the rest and says so, in one line and in several, so a text stays near the size of what it keeps", () => {
    const text = `${"x\u200B".repeat(MAX_MARKS + 5)}\u202E end`
    const kept = `${"x[U+200B]".repeat(MAX_MARKS)}x${NOTE}`
    expect([markedOneLine(text), markedInvisible(text)]).toEqual([kept, kept])
  })

  it("marks a text of as many runs as a window draws whole, with no note", () => {
    const text = `${"x\u200B".repeat(MAX_MARKS)} end`
    const whole = `${"x[U+200B]".repeat(MAX_MARKS)} end`
    expect([markedOneLine(text), markedInvisible(text)]).toEqual([whole, whole])
  })
})

describe("where a text's invisible characters are", () => {
  it("is each one's line, from 1, split at each newline, and its column in UTF-16 units", () => {
    const text = "\u200Bab\n\n\u{1F600}\u2060 \u26A0\uFE0F\r\n\n\u{E0100}x\u202E"
    expect(Array.from(invisibleCharactersIn(text))).toEqual([
      { line: 1, column: 1, codePoint: 0x200b },
      { line: 3, column: 3, codePoint: 0x2060 },
      { line: 5, column: 1, codePoint: 0xe0100 },
      { line: 5, column: 4, codePoint: 0x202e },
    ])
  })

  it("is none in a text without one, and each of a run, in order", () => {
    expect(Array.from(invisibleCharactersIn("plain\ntext\n"))).toEqual([])
    expect(
      Array.from(invisibleCharactersIn("\n\u200B\u200B"), ({ line, column }) => [line, column]),
    ).toEqual([
      [2, 1],
      [2, 2],
    ])
  })

  it("reads a long line of them once, so the last of a script file's longest length on one line is found within a test's time", () => {
    const found = Array.from(
      invisibleCharactersIn("\u200B".repeat(LIMITS.maxScriptChars) + "\nx\u200B"),
    )
    expect(found.length).toBe(LIMITS.maxScriptChars + 1)
    expect(found.slice(-2)).toEqual([
      { line: 1, column: LIMITS.maxScriptChars, codePoint: 0x200b },
      { line: 2, column: 2, codePoint: 0x200b },
    ])
  }, 5_000)
})

describe("markedKeepingColour", () => {
  it("keeps each colour sequence, and marks every other character a reader doesn't see, the ESC of any other sequence among them", () => {
    expect(
      markedKeepingColour("\u001b[1;31mred\u001b[0m \u202Etail \u001b[2K\u001b]0;t\u0007 \u001b[m"),
    ).toBe("\u001b[1;31mred\u001b[0m [U+202E]tail [U+001B][2K[U+001B]]0;t[U+0007] \u001b[m")
  })

  it("is markedInvisible for a text with no colour", () => {
    expect(markedKeepingColour("a\u200Bb\tc\nd")).toBe(markedInvisible("a\u200Bb\tc\nd"))
    expect(markedKeepingColour("")).toBe("")
  })

  const colour = (codes: string) => `\u001b[${codes}m`
  const shown = (codes: string) => `[U+001B][${codes}m`
  const reset = colour("0")

  /** What is printed for the colours before a text that ends them itself. */
  const before = (colours: string) =>
    markedKeepingColour(`${colours}x${reset}`).slice(0, -`x${reset}`.length)

  it("keeps each code but conceal, an underline's colour, and a colour with no value, which it writes as text", () => {
    for (let code = 0; code <= 107; code++)
      for (const codes of [`${code}`, `0${code}`, `1;${code}`, `${code};1`])
        expect(before(colour(codes))).toBe(
          [8, 38, 48, 58].includes(code) ? shown(codes) : colour(codes),
        )
  })

  it("writes as text the code that gives a text its background's colour, in one sequence or two, and keeps every other pair", () => {
    const setting = (named: number, bright: number, extended: number) => [
      ...Array.from({ length: 8 }, (_, n) => [n, `${named + n}`] as const),
      ...Array.from({ length: 8 }, (_, n) => [n, `${bright + n}`] as const),
      ...Array.from({ length: 256 }, (_, n) => [n < 16 ? n % 8 : n, `${extended};5;${n}`] as const),
      ...Array.from({ length: 4 }, (_, n) => [`rgb ${n}`, `${extended};2;0;${n};9`] as const),
    ]
    const wrong: string[] = []
    for (const [text, codes] of setting(30, 90, 38))
      for (const [background, behind] of setting(40, 100, 48))
        for (const [first, second] of [
          [codes, behind],
          [behind, codes],
        ] as const) {
          const kept = text === background ? shown : colour
          if (before(colour(`${first};${second}`)) !== kept(`${first};${second}`))
            wrong.push(`${first};${second}`)
          if (before(colour(first) + colour(second)) !== colour(first) + kept(second))
            wrong.push(`${first}, then ${second}`)
        }
    expect(wrong).toEqual([])
  })

  it("takes a colour's dark and bright shade for one, since terminals turn one into the other for bold, blinking and reversed text", () => {
    for (const codes of [
      "1;30;100",
      "1;7;90;40",
      "5;90;40",
      "37;107",
      "38;5;0;48;5;8",
      "38;5;9;41",
    ]) {
      expect(before(colour(codes))).toBe(shown(codes))
      expect(before(`${colour("1;5;7")}a${colour(codes)}`)).toBe(
        `${colour("1;5;7")}a${shown(codes)}`,
      )
    }
    for (const codes of ["1;30;101", "1;7;90;41", "38;5;16;100", "38;5;8;48;5;16"])
      expect(before(colour(codes))).toBe(colour(codes))
  })

  it("reads an extended colour whole, and forgets a colour that was reset", () => {
    for (const codes of [
      "38;5;8",
      "38;2;8;8;8",
      "38;5;41;1",
      "30;0;40",
      "30;39;40",
      "40;49;30",
      "30;40;31",
    ])
      expect(before(colour(codes))).toBe(colour(codes))
    expect(before(`${colour("30")}a${colour("40")}b${reset}c${colour("40")}`)).toBe(
      `${colour("30")}a${shown("40")}b${reset}c${colour("40")}`,
    )
  })

  it("writes as text a sequence that terminals read differently, since it hides the text in some", () => {
    const unfinished = ["38;5", "38;2;1;2", "48;2"]
    const misread = [
      "38;5;300",
      "38;5;",
      "38;2;1;2;256",
      "38;2;;;",
      "38;9;30",
      "48;0",
      "58;5;0",
      "108",
      "4294967304",
      Array.from({ length: 17 }, () => "1").join(";"),
    ].flatMap((codes) => [codes, `30;${codes};40`, `${codes};0`])
    for (const codes of [...unfinished, ...misread])
      expect(before(colour(codes))).toBe(shown(codes))
    const most = Array.from({ length: 16 }, () => "1").join(";")
    expect(before(colour(most))).toBe(colour(most))
  })

  it("takes a palette's colour for the same red, green and blue, and for no other", () => {
    for (const [index, rgb] of [
      [16, "0;0;0"],
      [21, "0;0;255"],
      [46, "0;255;0"],
      [67, "95;135;175"],
      [196, "255;0;0"],
      [231, "255;255;255"],
      [232, "8;8;8"],
      [255, "238;238;238"],
    ] as const) {
      const [red, ...others] = rgb.split(";")
      const near = [Math.abs(Number(red) - 1), ...others].join(";")
      for (const [one, other] of [
        [`38;5;${index}`, "48;2;"],
        [`48;5;${index}`, "38;2;"],
      ] as const) {
        expect(before(colour(`${one};${other}${rgb}`))).toBe(shown(`${one};${other}${rgb}`))
        expect(before(colour(`${one};${other}${near}`))).toBe(colour(`${one};${other}${near}`))
      }
    }
  })

  it("resets both colours at a 0 or an empty code, wherever it stands", () => {
    for (const code of ["0", "", "00"])
      for (const [first, second] of [
        ["30", "40"],
        ["40", "30"],
      ] as const) {
        const inOne = colour(`${first};${code};${second}`)
        const inThree = `${colour(first)}a${colour(code)}b${colour(second)}`
        expect(before(inOne)).toBe(inOne)
        expect(before(inThree)).toBe(inThree)
      }
  })

  it("holds the colours before a code it wrote as text, and before a line break", () => {
    for (const refused of ["0;8", "31;58;5;0", "38;5", "0;40;30"])
      expect(before(`${colour("30")}a${colour(refused)}b${colour("40")}`)).toBe(
        `${colour("30")}a${shown(refused)}b${shown("40")}`,
      )
    expect(before(`${colour("30")}a\nb${colour("40")}`)).toBe(`${colour("30")}a\nb${shown("40")}`)
  })

  it("keeps a label inside coloured text, whose neighbouring codes pass through the text's own colour", () => {
    for (const [text, background, label] of [
      ["31", "41", "37"],
      ["32", "42", "30"],
      ["90", "100", "97"],
    ] as const) {
      const line = `${colour(text)}a ${colour(background)}${colour(label)} FAIL ${colour(text)}${colour("49")} b${colour("39")}`
      expect(markedKeepingColour(line)).toBe(line)
    }
  })

  it("ends the colours with the text, so that none hides what is printed next, and adds nothing to a text that ends its own", () => {
    for (const open of ["31", "44", "1;38;5;200", "48;2;1;2;3"])
      expect(markedKeepingColour(`${colour(open)}a`)).toBe(`${colour(open)}a${reset}`)
    for (const line of [
      `${colour("31")}a${colour("39")}`,
      `${colour("31;44")}a${colour("49")}b${colour("39")}`,
      `${colour("31")}a${colour("")}`,
    ])
      expect(markedKeepingColour(line)).toBe(line)
    expect(markedKeepingColour(`${colour("30;40")}a`)).toBe(`${shown("30;40")}a`)
  })

  it("ends a style with the text, such as bold or inverse, so that it doesn't run on into what is printed next", () => {
    for (const on of [1, 2, 3, 4, 5, 6, 7, 9, 11, 19, 20, 21, 26, 51, 52, 53, 60, 64, 73, 74])
      expect(markedKeepingColour(`${colour(`${on}`)}a\nb`)).toBe(`${colour(`${on}`)}a\nb${reset}`)
  })

  it("adds a reset for a style only while the script has not turned it off", () => {
    const pairs = [
      [[1, 2], 22],
      [[3, 20], 23],
      [[4, 21], 24],
      [[5, 6], 25],
      [[7], 27],
      [[9], 29],
      [[11, 19], 10],
      [[26], 50],
      [[51, 52], 54],
      [[53], 55],
      [[60, 61, 62, 63, 64], 65],
      [[73, 74], 75],
    ] as const
    for (const [ons, off] of pairs)
      for (const on of ons)
        for (const [, other] of pairs) {
          const line = `${colour(`${on}`)}a${colour(`${other}`)}`
          expect(markedKeepingColour(line)).toBe(other === off ? line : `${line}${reset}`)
        }
    for (const line of [`${colour("1;2")}a${colour("22")}`, `${colour("7;4")}a${reset}`])
      expect(markedKeepingColour(line)).toBe(line)
    expect(markedKeepingColour(`${colour("7")}a${colour("27;8")}`)).toBe(
      `${colour("7")}a${shown("27;8")}${reset}`,
    )
  })

  it("reads no style in the values of an extended colour", () => {
    for (const values of ["38;5;7", "48;2;1;4;9"]) {
      const line = `${colour(values)}a${colour("39;49")}`
      expect(markedKeepingColour(line)).toBe(line)
      expect(markedKeepingColour(`${colour(`${values};7`)}a${colour("39;49")}`)).toBe(
        `${colour(`${values};7`)}a${colour("39;49")}${reset}`,
      )
    }
  })

  it("prints each character so that it is seen, and changes only a text that hides one, for any four codes with or without a text after each", () => {
    const parts = new RegExp(`${"\u001b"}\\[([0-9;]*)m|[^${"\u001b"}]+`, "gu")
    const read = (printed: string) => {
      let [text, background, concealed, seen] = ["", "", false, true]
      let bold = false
      for (const [, code] of printed.matchAll(parts)) {
        if (code === undefined) seen &&= !concealed && (text === "" || text !== background)
        else if (code === "0") [text, background, concealed, bold] = ["", "", false, false]
        else if (code === "1") bold = true
        else if (code === "8") concealed = true
        else if (code === "39") text = ""
        else if (code === "49") background = ""
        else if (/^[39]/u.test(code)) text = code.slice(-1)
        else if (/^(?:4|10)/u.test(code)) background = code.slice(-1)
      }
      return { seen, open: text !== "" || background !== "" || bold }
    }
    const codes = "0 1 8 30 31 39 40 41 49 100"
      .split(" ")
      .flatMap((code) => [colour(code), `${colour(code)}x`])
    const wrong: string[] = []
    let texts = [""]
    for (let length = 1; length <= 4; length++) {
      texts = texts.flatMap((start) => codes.map((code) => start + code))
      for (const start of texts) {
        const text = `${start}x`
        const printed = markedKeepingColour(text)
        const { seen, open } = read(printed)
        const given = read(text)
        const whole = given.seen && !text.includes(colour("8"))
        if (!seen || open || (whole && printed !== text + (given.open ? reset : "")))
          wrong.push(text)
      }
    }
    expect(wrong).toEqual([])
  })

  it("takes a code no terminal knows for one that changes no colour", () => {
    for (const unknown of ["56", "89", "98", "99"]) {
      const kept = colour(`30;${unknown}`)
      expect(before(`${kept}a${colour("40")}`)).toBe(`${kept}a${shown("40")}`)
    }
  })
})
