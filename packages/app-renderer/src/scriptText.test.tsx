import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { INVISIBLE_CHARACTER, MAX_MARKS, ScriptFiles } from "@runbooks/core/protocol"
import { copyFired } from "./test-utils/copy.ts"
import { installDom } from "./testDom.ts"

// A script in a box to copy (`ScriptCode`), in a jsdom page (testDom.ts): a
// copy of any part of it puts the script's own characters on the clipboard,
// in the page's own words, and leaves what it can't read to the browser.
// The scripts and the ranges are drawn from a seeded generator, and each
// copy is checked against the script itself.
const uninstall = installDom()
afterAll(uninstall)
const { ScriptCode, ScriptText } = await import("./scriptText.tsx")
const { SourceCode } = await import("./sourceView.tsx")
const { cleanup, fireEvent, render } = await import("@testing-library/react")
afterEach(() => {
  cleanup()
  globalThis.document.getSelection()?.removeAllRanges()
})

const INVISIBLE = new RegExp(INVISIBLE_CHARACTER.source, "u")
const INVISIBLE_EACH = new RegExp(INVISIBLE_CHARACTER.source, "gu")

/** A random number in [0, 1), the same sequence for the same seed. */
function generator(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

/** Characters a script holds that a reader doesn't see: one of each kind, astral ones too, each its own run. */
const HIDDEN = [
  0x202e, 0x200b, 0x2066, 0xfeff, 0xad, 0x08, 0xe0041, 0xe0042, 0x3164, 0x200d, 0x1d173,
]
/** What a script holds besides: letters, lines, a pair of surrogates, markup. */
const PLAIN = ["a", "b c", " ", "\n", "\t", "\r\n", "\u{1F600}", "é", "<b>&amp;", "'\"", "x"]

/** A script of `parts` pieces, hidden characters among them, in runs of up to three. */
function scriptOf(random: () => number, parts: number): string {
  const pick = <T,>(of: ReadonlyArray<T>): T => of[Math.floor(random() * of.length)] as T
  let script = ""
  for (let i = 0; i < parts; i++)
    script +=
      random() < 0.5
        ? pick(PLAIN)
        : String.fromCodePoint(pick(HIDDEN)).repeat(1 + Math.floor(random() * 3))
  return script
}

const drawn = (text: string) => {
  const view = render(<ScriptCode text={text} language="bash" className="block-command" />)
  const pre = view.container.querySelector("pre") as HTMLElement
  const code = pre.querySelector("code") as HTMLElement
  return { ...view, pre, code }
}

/** Selects from `from` to `to`, each a node and an offset in it, as a drag does. */
function select(from: readonly [Node, number], to: readonly [Node, number]): Range {
  const range = globalThis.document.createRange()
  range.setStart(...from)
  range.setEnd(...to)
  const selection = globalThis.document.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  return range
}

/**
 * A copy fired at `from`, as the browser fires it: what the page put on
 * the clipboard, and whether the browser was left to copy the selection.
 */
function copying(from: Element) {
  const held = new Map<string, string>()
  const clipboardData = {
    setData: (type: string, data: string) => void held.set(type, data),
    getData: (type: string) => held.get(type) ?? "",
  }
  const leftToBrowser = fireEvent.copy(from, { clipboardData })
  return { text: held.get("text/plain"), types: [...held.keys()], leftToBrowser }
}

describe("a copy of a script's box", () => {
  it("is the script itself for the whole of any script that holds a hidden character, and the browser's for one that holds none", () => {
    const random = generator(12345)
    let marked = 0
    for (let n = 0; n < 300; n++) {
      const script = scriptOf(random, 1 + Math.floor(random() * 14))
      const { pre, unmount } = drawn(script)
      globalThis.document.getSelection()?.selectAllChildren(pre)
      const copy = copying(pre)
      if (INVISIBLE.test(script)) {
        marked++
        expect({ script, copy }).toEqual({
          script,
          copy: { text: script, types: ["text/plain"], leftToBrowser: false },
        })
        // The page draws the marks, never the characters.
        expect(pre.innerHTML).not.toMatch(INVISIBLE)
      } else
        expect({ script, copy }).toEqual({
          script,
          copy: { text: undefined, types: [], leftToBrowser: true },
        })
      unmount()
    }
    // Most of the scripts held one: the loop copied something.
    expect(marked).toBeGreaterThan(200)
  })

  it("counts an invisible character past U+FFFF as the two units it is, so the parts of the drawing add up to the script", () => {
    const script = "a\u{E0041}\u{E0041}b\u{1D173}"
    const { pre } = drawn(script)
    globalThis.document.getSelection()?.selectAllChildren(pre)
    expect(copying(pre).text).toBe(script)
  })

  it("is the part of the script a range covers, as a person's drag selects it, a mark a range reaches into whole", () => {
    const random = generator(777)
    let copied = 0
    for (let n = 0; n < 150; n++) {
      const script = scriptOf(random, 2 + Math.floor(random() * 10))
      if (!INVISIBLE.test(script)) continue
      const { pre, code, unmount } = drawn(script)
      const parts = Array.from(code.childNodes)
      // What each part stands for: [start, end) in the script, and whether it is a mark.
      const spans: { start: number; end: number; mark: boolean }[] = []
      let at = 0
      for (const part of parts) {
        const mark = part instanceof Element
        const length = mark
          ? Number(part.getAttribute("data-count")) *
            String.fromCodePoint(Number(part.getAttribute("data-code-point"))).length
          : (part as Text).data.length
        spans.push({ start: at, end: at + length, mark })
        at += length
      }
      // The parts add up to the script.
      expect(at).toBe(script.length)
      // Each place a range can start or end in, with the place it is in the script for each side.
      const places: {
        node: Node
        offset: number
        scriptAt: (side: "start" | "end") => number
      }[] = [
        { node: pre, offset: 0, scriptAt: () => 0 },
        { node: pre, offset: 1, scriptAt: () => script.length },
      ]
      for (let k = 0; k <= parts.length; k++)
        places.push({
          node: code,
          offset: k,
          scriptAt: () => (k === parts.length ? script.length : spans[k]!.start),
        })
      parts.forEach((part, index) => {
        const span = spans[index]!
        if (!span.mark) {
          for (let o = 0; o <= (part as Text).data.length; o++)
            places.push({ node: part, offset: o, scriptAt: () => span.start + o })
        } else {
          const inside = part.firstChild!
          for (let o = 0; o <= (inside as Text).data.length; o++)
            places.push({
              node: inside,
              offset: o,
              scriptAt: (side) => (side === "start" ? span.start : span.end),
            })
        }
      })
      for (let r = 0; r < 6; r++) {
        let first = places[Math.floor(random() * places.length)]!
        let last = places[Math.floor(random() * places.length)]!
        // In document order, as a range's start is before its end.
        const before = globalThis.document.createRange()
        before.setStart(first.node, first.offset)
        before.collapse(true)
        if (before.comparePoint(last.node, last.offset) < 0) [first, last] = [last, first]
        const range = select([first.node, first.offset], [last.node, last.offset])
        const from = first.node instanceof Element ? first.node : first.node.parentElement!
        const low = first.scriptAt("start")
        const high = last.scriptAt("end")
        const expected = low >= high ? undefined : script.slice(low, high)
        const copy = copying(from)
        expect({ script, range: [first.offset, last.offset], text: copy.text }).toEqual({
          script,
          range: [first.offset, last.offset],
          text: expected,
        })
        // What it left to the browser is what it did not copy itself.
        expect(copy.leftToBrowser).toBe(expected === undefined)
        void range
        copied++
      }
      unmount()
    }
    expect(copied).toBeGreaterThan(500)
  })

  it("is a whole mark, in a range that ends at the start of its text, and the script's end, in one that ends after the last part", () => {
    const script = "ab\u202Ecd"
    const { code } = drawn(script)
    const [first, mark, last] = Array.from(code.childNodes)
    const inMark = mark!.firstChild!
    select([first!, 0], [inMark, 0])
    expect(copying(code).text).toBe("ab\u202E")
    select([inMark, 3], [last!, 2])
    expect(copying(code).text).toBe("\u202Ecd")
    select([code, 0], [code, code.childNodes.length])
    expect(copying(code).text).toBe(script)
  })

  it("is left to the browser for a selection that is empty, one that reaches outside the box, and one of more than one range", () => {
    const script = "ab\u202Ecd"
    const { container, code, pre } = drawn(script)
    const outside = globalThis.document.createElement("p")
    outside.textContent = "beyond the box"
    container.append(outside)
    const [first] = Array.from(code.childNodes)
    // A caret in the text, with nothing selected.
    select([first!, 1], [first!, 1])
    expect(copying(code)).toEqual({ text: undefined, types: [], leftToBrowser: true })
    // A range that starts or ends outside the box.
    select([first!, 0], [outside.firstChild!, 4])
    expect(copying(code)).toEqual({ text: undefined, types: [], leftToBrowser: true })
    select([outside.firstChild!, 1], [first!, 2])
    expect(copying(code)).toEqual({ text: undefined, types: [], leftToBrowser: true })
    // A selection of two ranges, as Firefox makes one.
    const whole = globalThis.document.createRange()
    whole.selectNodeContents(pre)
    // The page's own method is replaced for the copy, and its prototype's is back once the replacement is deleted.
    Object.defineProperty(globalThis.document, "getSelection", {
      configurable: true,
      value: () => ({ rangeCount: 2, getRangeAt: () => whole }),
    })
    try {
      expect(copying(code)).toEqual({ text: undefined, types: [], leftToBrowser: true })
    } finally {
      Reflect.deleteProperty(globalThis.document, "getSelection")
    }
    // And with no range at all.
    globalThis.document.getSelection()?.removeAllRanges()
    expect(copying(code)).toEqual({ text: undefined, types: [], leftToBrowser: true })
  })

  it("is left to the browser for a drawing that does not add up to the script", () => {
    const { pre, code } = drawn("ab\u202Ecd\u200B")
    // Another script's drawing in the box: one of its marks is gone.
    code.querySelector("mark")?.remove()
    globalThis.document.getSelection()?.selectAllChildren(pre)
    expect(copying(pre)).toEqual({ text: undefined, types: [], leftToBrowser: true })
  })

  it("is the script to its end for a range that reaches the note that the rest isn't drawn", () => {
    const script = `${"x\u200B".repeat(MAX_MARKS + 5)}\u202E end\n`
    const { pre, code } = drawn(script)
    const note = code.querySelector(".next-run-cut")
    expect(note).not.toBeNull()
    globalThis.document.getSelection()?.selectAllChildren(pre)
    expect(copying(pre).text).toBe(script)
    select([note!.firstChild!, 3], [note!.firstChild!, 10])
    const tail = copying(note!).text ?? ""
    expect(tail.length).toBeGreaterThan(0)
    expect(script.endsWith(tail)).toBe(true)
    // None of the characters were drawn, past the marks or among them.
    expect(code.innerHTML.match(INVISIBLE_EACH)).toBeNull()
  })
})

describe("a text drawn in colours", () => {
  /** `text` in `classed`'s parts, drawn: its box. */
  const coloured = (text: string, classed: ReadonlyArray<readonly [string, string]> | undefined) =>
    render(<ScriptText text={text} classed={classed} />).container

  /** What a reader is told of each mark, in order: what it says, and where it is. */
  const marksOf = (box: Element) =>
    Array.from(box.querySelectorAll("mark"), (mark) => [mark.textContent, mark.title])

  it("marks a run the colours split as one mark, where it is in the whole text, between the parts it was in", () => {
    const box = coloured("ab\u200B\u200Bcd\n\u200Bef", [
      ["x", "ab\u200B"],
      ["y", "\u200Bcd\n"],
      ["", "\u200Bef"],
    ])
    expect(marksOf(box)).toEqual([
      ["U+200B ×2", "2 invisible characters, each U+200B, from line 1, column 3"],
      ["U+200B", "An invisible character, U+200B, at line 2, column 1"],
    ])
    expect(
      Array.from(box.querySelectorAll("span"), (part) => [part.className, part.textContent]),
    ).toEqual([
      ["x", "ab"],
      ["y", "cd\n"],
    ])
    // The text outside the parts is no element, and no element is in another.
    expect(box.lastChild?.textContent).toBe("ef")
    expect(box.querySelectorAll("span span, span mark, mark span")).toHaveLength(0)
    expect(box.innerHTML.match(INVISIBLE_EACH)).toBeNull()
  })

  it("draws a text that holds nothing to mark as its parts, and a part of no classes as text", () => {
    const box = coloured("a = 1\n", [
      ["", "a "],
      ["op", "="],
      ["", " "],
      ["num", "1"],
      ["", "\n"],
    ])
    expect(
      Array.from(box.childNodes, (node) => [node.nodeName, (node as Element).className ?? ""]),
    ).toEqual([
      ["#text", ""],
      ["SPAN", "op"],
      ["#text", ""],
      ["SPAN", "num"],
      ["#text", ""],
    ])
    expect(box.textContent).toBe("a = 1\n")
  })

  it("says what it says drawn plain, for any colours split any text anywhere", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const random = generator(seed)
      const text = scriptOf(random, 40)
      // Cut at random places, into parts of random classes.
      const classed: Array<readonly [string, string]> = []
      for (let at = 0; at < text.length;) {
        const end = Math.min(text.length, at + 1 + Math.floor(random() * 6))
        classed.push([["", "a", "b"][Math.floor(random() * 3)] ?? "", text.slice(at, end)])
        at = end
      }
      const plain = coloured(text, undefined)
      const split = coloured(text, classed)
      expect([seed, split.textContent, marksOf(split)]).toEqual([
        seed,
        plain.textContent,
        marksOf(plain),
      ])
      expect(split.innerHTML.match(INVISIBLE_EACH)).toBeNull()
    }
  })

  it("stops at as many marks as any text does, and says the rest isn't drawn", () => {
    const text = "a\u200B".repeat(MAX_MARKS + 5)
    const half = text.length / 2
    const box = coloured(text, [
      ["x", text.slice(0, half)],
      ["", text.slice(half)],
    ])
    expect(box.querySelectorAll("mark")).toHaveLength(MAX_MARKS)
    expect(box.querySelector(".next-run-cut")).not.toBeNull()
    expect(box.innerHTML.match(INVISIBLE_EACH)).toBeNull()
    expect(box.textContent).toBe(coloured(text, undefined).textContent)
  })

  // Parts of the text's own length, whose characters are not the text's, are
  // not the text: drawn from them, a hidden character of the parts, where the
  // text has none, would reach the page raw.
  describe("draws the text, as it is drawn plain, for parts that are as long as it, and are not it", () => {
    const expectPlain = (text: string, classed: ReadonlyArray<readonly [string, string]>) => {
      const box = coloured(text, classed)
      expect(box.innerHTML.match(INVISIBLE_EACH)).toBeNull()
      expect(box.innerHTML).toBe(coloured(text, undefined).innerHTML)
    }

    it("with two runs swapped", () => {
      expectPlain("ab\u200Bcd", [
        ["x", "cd"],
        ["y", "ab\u200B"],
      ])
    })

    it("with a hidden character one place on", () => {
      expectPlain("ab\u202Ecd", [
        ["x", "a"],
        ["y", "b"],
        ["x", "c\u202E"],
        ["", "d"],
      ])
    })

    it("with a character that is there twice dropped, and another one twice", () => {
      expectPlain("aa\u200Bb", [
        ["x", "a"],
        ["y", "\u200B"],
        ["x", "b"],
        ["", "b"],
      ])
    })

    // A run of hidden characters, one of which the parts lose at its end, for a character
    // of another part: the drawing must end, as the plain text's does.
    it("with a part that loses the last character of a run, and another that gains one", () => {
      expectPlain("ab\u200B\u200B\u200B", [
        ["x", "ab\u200B\u200B"],
        ["", "b"],
      ])
    })
  })

  it("draws the text, in no classes, for parts that don't make it", () => {
    const box = coloured("ab\u200Bc", [["x", "ab"]])
    expect(box.querySelectorAll("span")).toHaveLength(0)
    expect(box.textContent).toBe("abU+200Bc")
    expect(marksOf(box)).toEqual([
      ["U+200B", "An invisible character, U+200B, at line 1, column 3"],
    ])
  })
})

// A joiner or a tag character is no mark where it is in a recommended emoji sequence (Unicode's RGI list), drawn as
// one emoji, and is one anywhere else: the window reads the same rule as the engine does. Built with fromCodePoint,
// so no file holds one as the character itself.
describe("a text with emoji", () => {
  const ZWJ = String.fromCodePoint(0x200d)
  const SMILE = String.fromCodePoint(0x1f600)
  const FAMILY = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466)
  const tagged = (letters: string): string =>
    String.fromCodePoint(
      0x1f3f4,
      ...Array.from(letters, (letter) => 0xe0000 + (letter.codePointAt(0) ?? 0)),
      0xe007f,
    )
  const marksOf = (text: string) =>
    Array.from(
      render(<ScriptText text={text} oneLine />).container.querySelectorAll("mark"),
      (mark) => mark.textContent,
    )

  it("draws a family and England's flag as they are, with no mark", () => {
    for (const text of [
      `a ${FAMILY} b`,
      `in ${tagged("gbeng")} fra`,
      `${FAMILY}${tagged("gbwls")}`,
    ])
      expect([text, marksOf(text)]).toEqual([text, []])
  })

  it("marks the joiner between two faces and the tags of any other flag, one mark for each", () => {
    expect(marksOf(`${SMILE}${ZWJ}${SMILE}`)).toEqual(["U+200D"])
    expect(marksOf(`${FAMILY}${ZWJ}${SMILE}`)).toEqual(["U+200D"])
    expect(marksOf(tagged("hi"))).toEqual(["U+E0068", "U+E0069", "U+E007F"])
    expect(marksOf(tagged("gbeng").slice(2))).toEqual([
      "U+E0067",
      "U+E0062",
      "U+E0065",
      "U+E006E",
      "U+E0067",
      "U+E007F",
    ])
  })
})

describe("a script's source view", () => {
  it("copies the script's own characters from its box, a ZWJ or a BOM it holds too", () => {
    const text = "echo a\u200Db\uFEFFc\n"
    const { files } = Schema.decodeUnknownSync(ScriptFiles)({
      document: `sha256:${"1".repeat(64)}`,
      files: [{ path: "greet.sh", language: "bash", text }],
    })
    const [file] = files
    if (file === undefined) throw new Error("one file")
    const view = render(
      <SourceCode path={file.path} open shown={{ _tag: "Read", files }} onToggle={() => {}} />,
    )
    const box = view.getByLabelText("Source code")
    globalThis.document.getSelection()?.selectAllChildren(box)
    expect(copyFired((init) => fireEvent.copy(box, init))).toEqual({ text, leftToBrowser: false })
  })
})
