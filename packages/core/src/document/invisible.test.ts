import { describe, expect, it } from "bun:test"
import { cutText } from "../cut-text.ts"
import { INVISIBLE_CHARACTER as PROTOCOL_INVISIBLE_CHARACTER } from "../engine/protocol.ts"
import {
  codePointName,
  INVISIBLE_CHARACTER,
  invisibleCharactersIn,
  MARK_PATTERN,
  marksIn,
  markedInvisible,
  markedKeepingColour,
  markedOneLine,
  markedOneLineWithin,
  startMarkedWithin,
} from "./invisible.ts"

const invisible = (codePoint: number): boolean =>
  INVISIBLE_CHARACTER.test(String.fromCodePoint(codePoint))

// Each class the rule's properties hold, and which way it goes: every one
// is invisible, listed where a text is shown, but U+FE0F after a character that
// takes it. A row per class, so a change to one fails its own row.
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
    // After an emoji, a symbol that has one, a digit's keycap and an emoji past U+FFFF.
    for (const text of ["\u26A0\uFE0F", "\u00A9\uFE0F", "1\uFE0F\u20E3", "\u{1F600}\uFE0F"])
      expect(marked(text)).toBe(text)
    // After a letter, a space, a mark of its own, another U+FE0F or nothing it is as invisible as it is there.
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
    // One line's marks hold it alike.
    expect(markedOneLine("x\uFE0F\n\u26A0\uFE0F")).toBe("x[U+FE0F][U+000A]\u26A0\uFE0F")
  })

  // Unicode's emoji-sequences.txt lists a digit, # and * as an emoji only in a
  // keycap, with U+20E3 after U+FE0F. `1` with U+FE0F and no keycap draws as
  // the digit, so the selector is as invisible as it is after a letter.
  // \u00A9, \u00AE and the rest of `\p{Emoji}` are emoji with U+FE0F alone.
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
    // The same characters with no keycap after them, and a keycap with another character between.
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

  // Unicode's emoji ZWJ sequences: one emoji of several, drawn as one. Built with fromCodePoint, so no file holds a
  // joiner as the character itself, which the scan of the repo's files finds.
  const ZWJ = String.fromCodePoint(0x200d)
  const SMILE = String.fromCodePoint(0x1f600)
  const JOINED = [
    ["a rainbow flag: a flag, U+FE0F, a joiner and a rainbow", [0x1f3f3, 0xfe0f, 0x200d, 0x1f308]],
    ["a family: three joined people", [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467]],
    ["a woman technologist with a skin tone", [0x1f469, 0x1f3fd, 0x200d, 0x1f4bb]],
    ["a heart on fire: a heart, U+FE0F and a flame", [0x2764, 0xfe0f, 0x200d, 0x1f525]],
  ] as const

  it.each(JOINED)("passes U+200D where it joins two emoji, in %s", (_, codePoints) => {
    const sequence = String.fromCodePoint(...codePoints)
    expect([markedInvisible(sequence), markedOneLine(sequence)]).toEqual([sequence, sequence])
    // In a name with text on both sides, and one of them beside another.
    expect(markedOneLine(`in${sequence}fra ${sequence}${sequence}`)).toBe(
      `in${sequence}fra ${sequence}${sequence}`,
    )
  })

  // A joiner that joins nothing is as invisible as it was: it can hide a character's end or sit unseen in a name.
  it.each([
    ["alone", ZWJ, "[U+200D]"],
    ["after a letter", `a${ZWJ}${SMILE}`, `a[U+200D]${SMILE}`],
    ["before a letter", `${SMILE}${ZWJ}a`, `${SMILE}[U+200D]a`],
    ["between two letters", `a${ZWJ}b`, "a[U+200D]b"],
    ["between two digits, which are emoji only in a keycap", `1${ZWJ}2`, "1[U+200D]2"],
    ["at the start of a text", `${ZWJ}${SMILE}`, `[U+200D]${SMILE}`],
    ["at the end of a text", `${SMILE}${ZWJ}`, `${SMILE}[U+200D]`],
    [
      "after a sequence's last emoji, at the end",
      `${SMILE}${ZWJ}${SMILE}${ZWJ}`,
      `${SMILE}${ZWJ}${SMILE}[U+200D]`,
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
  ])("marks U+200D %s", (_, text, marked) => {
    expect(markedInvisible(text)).toBe(marked)
    expect(markedOneLine(text)).toBe(marked.replaceAll("\n", "[U+000A]"))
  })

  // The tag characters are marked on their own, as they were: only the joiner's own verdict skips them.
  it("looks past tag characters between an emoji and its joiner, and marks the tags", () => {
    expect(markedInvisible(`${SMILE}\u{E0067}${ZWJ}${SMILE}`)).toBe(
      `${SMILE}[U+E0067]${ZWJ}${SMILE}`,
    )
  })

  // The look back from a joiner over its skin tones read the whole run at each of its characters: 80,000 took 3 s,
  // 400,000 more than a minute.
  it("reads a long run of skin tones before a joiner once, so a text of 400,000 is marked within a test's time", () => {
    const tone = String.fromCodePoint(0x1f3fd)
    const text = `${SMILE}${tone.repeat(400_000)}${ZWJ}${SMILE}`
    expect([markedInvisible(text) === text, Array.from(invisibleCharactersIn(text))]).toEqual([
      true,
      [],
    ])
    expect(markedInvisible(`x${tone.repeat(400_000)}${ZWJ}${SMILE}`)).toBe(
      `x${tone.repeat(400_000)}[U+200D]${SMILE}`,
    )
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
    // 20 characters whole, 15 of marks of "a" and three of its own: the start that fits is "a[U+202E]b".
    expect(markedOneLineWithin("a\u202eb\nc", 11)).toBe("a[U+202E]b…")
    expect(markedOneLineWithin("a\u202eb\nc", 1)).toBe("…")
    // Half of an emoji is no start, and a long text is read only as far as it can show.
    expect(markedOneLineWithin("\u{1F600}\u{1F600}", 3)).toBe("\u{1F600}…")
    const long = `${"x".repeat(1_000_000)}\u202e`
    expect(markedOneLineWithin(long, 100)).toBe(`${"x".repeat(99)}…`)
    // Each result fits, whatever the text holds.
    for (const text of ["\u202e".repeat(50), "\n\t".repeat(30), "ab\u200b".repeat(40)])
      expect(markedOneLineWithin(text, 40).length).toBeLessThanOrEqual(40)
  })

  // A start that ends between U+FE0F and the keycap U+20E3 after it marks the selector alone: it is longer marked
  // than the start that holds the keycap. The longest start that fits is found past it.
  it("cuts at the longest start whose marks fit when a keycap is cut, whole or not at all", () => {
    const keycap = "1\uFE0F\u20E3"
    const letters = (count: number) => "x".repeat(count)
    // 95 letters and a keycap are 98 characters, which marked are 98: the start of 99 with a letter after fits.
    expect(markedOneLineWithin(`${letters(95)}${keycap}tail`, 100)).toBe(
      `${letters(95)}${keycap}t…`,
    )
    expect(startMarkedWithin(`${letters(95)}${keycap}tail`, 99, markedOneLine)).toBe(
      `${letters(95)}${keycap}t`,
    )
    expect(startMarkedWithin(`${letters(95)}${keycap}tail`, 99, markedInvisible)).toBe(
      `${letters(95)}${keycap}t`,
    )
    // The keycap doesn't fit: the start ends before it, with the digit, never after the digit's selector marked alone.
    expect(markedOneLineWithin(`${letters(97)}${keycap}tail`, 100)).toBe(`${letters(97)}1…`)
    expect(startMarkedWithin(`${letters(97)}${keycap}`, 99, markedOneLine)).toBe(`${letters(97)}1`)
    // Each result fits, whatever the keycaps and marks in the text.
    for (const text of [
      keycap.repeat(40),
      `${keycap}\u202E`.repeat(20),
      `a\u200B${keycap}`.repeat(15),
    ])
      for (const max of [10, 40, 41, 99, 100])
        expect([max, markedOneLineWithin(text, max).length <= max]).toEqual([max, true])
  })

  // A start that ends right after a joiner marks it alone, `[U+200D]`, longer than the start that holds the emoji
  // after it, which marks the joiner as nothing: the longest start that fits is found past it.
  it("cuts at the longest start whose marks fit when a joiner between two emoji is cut, whole or not at all", () => {
    const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
    const flag = String.fromCodePoint(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)
    const longest = (text: string, max: number): string => {
      let best = ""
      for (let length = 0; length <= text.length; length++) {
        const start = cutText(text, length)
        if (markedOneLine(start).length <= max && start.length >= best.length) best = start
      }
      return best
    }
    for (const text of [
      `xxxxx${family}tail`,
      `${family}${family}`,
      `ab${flag}${flag}c`,
      `a${family}\u202E${flag}`,
    ])
      for (let max = 0; max <= markedOneLine(text).length; max++)
        expect([max, startMarkedWithin(text, max, markedOneLine)]).toEqual([
          max,
          longest(text, max),
        ])
    // 5 letters and a family are 13 characters: a start of 12 ends after the second joiner, and marks as 20.
    expect(markedOneLineWithin(`xxxxx${family}tail`, 14)).toBe(`xxxxx${family}…`)
  })

  it("writes a lone surrogate, half of a character, as a mark, a run of one as one, and leaves a whole character", () => {
    // A high surrogate no low one follows, and a low one no high one precedes.
    expect(markedInvisible("a\uD800b\uDC00c")).toBe("a[U+D800]b[U+DC00]c")
    expect(markedOneLine("a\uD800\uD800b\n")).toBe("a[U+D800 ×2]b[U+000A]")
    // An emoji is two units and one character: written whole, or as the pair it is.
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
    // The characters themselves are no mark, and nor is a code point written another way.
    expect(marksIn("Caf\u00ADe \u202e U+202E [U+202]", 3)).toEqual([])
  })

  it("names a code point as Unicode does, in four hex digits at least", () => {
    expect([0x1b, 0x202e, 0xe0041].map(codePointName)).toEqual(["U+001B", "U+202E", "U+E0041"])
  })
})

describe("a text with more invisible characters than are marked", () => {
  // As many marks as a window draws of one text (app-renderer's ScriptText), then a note in place of the rest.
  const NOTE = "[The rest isn't shown: it holds more invisible characters than are marked, 1,000.]"

  it("marks 1,000 runs, then cuts the rest and says so, in one line and in several, so a text stays near the size of what it keeps", () => {
    const text = `${"x\u200B".repeat(1_005)}\u202E end`
    const kept = `${"x[U+200B]".repeat(1_000)}x${NOTE}`
    expect([markedOneLine(text), markedInvisible(text)]).toEqual([kept, kept])
  })

  it("marks a text of 1,000 runs whole, with no note", () => {
    const text = `${"x\u200B".repeat(1_000)} end`
    const whole = `${"x[U+200B]".repeat(1_000)} end`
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

  // The scan looked for the next line break from each
  // character it found, so 1 MiB of them on one line took 16 s. A script
  // file holds up to LIMITS.maxScriptChars.
  it("reads a long line of them once, so the last of 1 MiB on one line is found within a test's time", () => {
    const found = Array.from(invisibleCharactersIn("\u200B".repeat(1_048_576) + "\nx\u200B"))
    expect(found.length).toBe(1_048_577)
    expect(found.slice(-2)).toEqual([
      { line: 1, column: 1_048_576, codePoint: 0x200b },
      { line: 2, column: 2, codePoint: 0x200b },
    ])
  })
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
})
