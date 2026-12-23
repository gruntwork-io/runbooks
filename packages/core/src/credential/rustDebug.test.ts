import { describe, expect, it } from "bun:test"
import { debugQuoted, listed, quotedWithin, shownPath } from "./rustDebug.ts"

// The expected text is what Rust 1.100 (Unicode 18) prints for `{:?}`, the toolchain the plugins use.

const quoted = (...codes: ReadonlyArray<number>) => debugQuoted(String.fromCodePoint(...codes))
const written = (code: number) => `"\\u{${code.toString(16)}}"`

describe("debugQuoted", () => {
  it("escapes the vowel signs that are Grapheme_Extend marks, which a general category does not name", () => {
    const codes = [0x09be, 0x0bbe, 0x0d3e, 0x0cc2, 0x0dcf]
    expect(codes.map((code) => quoted(code))).toEqual(codes.map(written))
  })

  it("escapes the Hangul fillers, which are default-ignorable letters", () => {
    const codes = [0x115f, 0x1160, 0x3164, 0xffa0]
    expect(codes.map((code) => quoted(code))).toEqual(codes.map(written))
  })

  it("escapes combining marks, controls, format characters, white space other than the space, private use and unassigned code points", () => {
    const codes = [
      0x0301, 0x034f, 0x0001, 0x007f, 0x0085, 0x00a0, 0x00ad, 0x1680, 0x200b, 0x2028, 0x202e,
      0x3000, 0xfeff, 0xe000, 0xf0000, 0x0378, 0xfffe, 0xe0001, 0xe0100, 0x10ffff,
    ]
    expect(codes.map((code) => quoted(code))).toEqual(codes.map(written))
  })

  it("escapes the format characters that are neither marks nor default-ignorable, which only their category names", () => {
    const codes = [0x0600, 0x0605, 0x06dd, 0x070f]
    expect(codes.map((code) => quoted(code))).toEqual(codes.map(written))
  })

  it("escapes a mark in the middle of a text as well as at its start", () => {
    expect(debugQuoted(`a${String.fromCodePoint(0x09be)}b`)).toBe('"a\\u{9be}b"')
  })

  it("keeps the halfwidth katakana marks, which Rust prints though they are Grapheme_Extend", () => {
    expect(quoted(0xff9e, 0xff9f)).toBe(`"${String.fromCodePoint(0xff9e, 0xff9f)}"`)
  })

  it("names a quote, a backslash and the line and tab controls as Rust does, and leaves a single quote", () => {
    expect(debugQuoted(`a"b\\c\nd\re\tf\0g'h`)).toBe(`"a\\"b\\\\c\\nd\\re\\tf\\0g'h"`)
  })

  it("keeps a space, printable ASCII, letters of other scripts and an emoji", () => {
    const kept = `a Z~ é ${String.fromCodePoint(0x65e5, 0x672c, 0x1f600, 0x0905)}`
    expect(debugQuoted(kept)).toBe(`"${kept}"`)
  })
})

describe("quotedWithin", () => {
  it("writes what debugQuoted writes while the escaped text fits", () => {
    const text = `it's a "b"\n`
    expect(quotedWithin(text, 14)).toBe(debugQuoted(text))
    expect(quotedWithin("a".repeat(256), 256)).toBe(`"${"a".repeat(256)}"`)
  })

  it("cuts the escaped text to the limit, even in the middle of an escape, and marks only a cut", () => {
    expect(quotedWithin("a".repeat(257), 256)).toBe(`"${"a".repeat(256)}…"`)
    expect(quotedWithin("ab\u202e", 5)).toBe('"ab\\u{…"')
  })

  it("counts an emoji as one character", () => {
    const emoji = String.fromCodePoint(0x1f600)
    expect(quotedWithin(emoji.repeat(3), 2)).toBe(`"${emoji.repeat(2)}…"`)
  })
})

describe("listed", () => {
  it("joins up to its limit of items, and counts the ones past it", () => {
    expect(listed([], ", ", 2)).toBe("")
    expect(listed(["a", "b"], ", ", 2)).toBe("a, b")
    expect(listed(["a", "b", "c"], "; ", 2)).toBe("a; b and 1 more")
  })
})

describe("shownPath", () => {
  it("escapes a control or hidden character as Rust does, and leaves a backslash and quotes", () => {
    expect(shownPath(`C:\\a "b" 'c'\u001b[2J\n\u202e`)).toBe(
      String.raw`C:\a "b" 'c'\u{1b}[2J\n\u{202e}`,
    )
  })

  it("cuts a path past 1024 characters, counted before they are escaped, and marks only a cut", () => {
    const whole = `/${"é".repeat(1023)}`
    expect(shownPath(whole)).toBe(whole)
    expect(shownPath(`${whole}é`)).toBe(`${whole}…`)
    expect(shownPath(`/${"\u001b".repeat(1023)}`)).toBe(`/${String.raw`\u{1b}`.repeat(1023)}`)
  })
})
