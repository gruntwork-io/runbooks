import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"

// Find in page's matching, painting and scrolling, over a jsdom page.
// jsdom lays nothing out, so a test that needs a box gives it one
// (`withLayout`), and it has no Custom Highlight API (`withHighlights`).
const uninstall = installDom()
afterAll(uninstall)
const {
  clearHighlights,
  FIND_ACTIVE_HIGHLIGHT,
  FIND_IGNORE,
  FIND_MATCH_HIGHLIGHT,
  findTextRanges,
  firstMatchInView,
  indexAtOrAfter,
  paintHighlights,
  scrollRangeIntoView,
} = await import("./matches.ts")

function mount(html: string): HTMLElement {
  const root = document.createElement("div")
  root.innerHTML = html
  document.body.appendChild(root)
  return root
}

const texts = (ranges: Range[]) => ranges.map((r) => r.toString())

afterEach(() => {
  document.body.innerHTML = ""
})

describe("findTextRanges", () => {
  it("matches in any case, several times in one text node", () => {
    const root = mount("<p>Alpha beta ALPHA alpha</p>")
    expect(texts(findTextRanges(root, "alpha"))).toEqual(["Alpha", "ALPHA", "alpha"])
  })

  it("finds a match that spans inline elements", () => {
    const root = mount("<p>run <code>aws <span>s3</span> ls</code> now</p>")
    expect(texts(findTextRanges(root, "aws s3 ls"))).toEqual(["aws s3 ls"])
    expect(texts(findTextRanges(root, "run aws"))).toEqual(["run aws"])
  })

  it("does not match across block elements", () => {
    const root = mount("<p>foo</p><p>bar</p><div>baz<div></div>qux</div><div><p>one</p>two</div>")
    expect(findTextRanges(root, "foobar")).toEqual([])
    expect(findTextRanges(root, "bazqux")).toEqual([])
    expect(findTextRanges(root, "onetwo")).toEqual([])
    expect(texts(findTextRanges(root, "baz"))).toEqual(["baz"])
  })

  it("does not match across a line break", () => {
    const root = mount("<p>first<br>second</p>")
    expect(findTextRanges(root, "firstsecond")).toEqual([])
    expect(texts(findTextRanges(root, "second"))).toEqual(["second"])
  })

  it("reads a space in the query as any run of whitespace", () => {
    // A paragraph's text node keeps the markdown's soft line breaks, which draw as one space.
    const root = mount("<p>deploy the\nlambda   function</p>")
    expect(texts(findTextRanges(root, "the lambda function"))).toEqual(["the\nlambda   function"])
  })

  it("reads every other character as written", () => {
    const root = mount("<p>axb a.b (x) [y] $HOME a*b a/b \\d {1}</p>")
    for (const query of ["a.b", "(x)", "[y]", "a*b", "a/b", "\\d", "{1}"]) {
      expect(texts(findTextRanges(root, query))).toEqual([query])
    }
    expect(texts(findTextRanges(root, "$home"))).toEqual(["$HOME"])
  })

  it("finds nothing for an empty or blank query", () => {
    const root = mount("<p>some text</p>")
    expect(findTextRanges(root, "")).toEqual([])
    expect(findTextRanges(root, "   ")).toEqual([])
  })

  it("leaves out what FIND_IGNORE marks, scripts, styles, form fields and inert content", () => {
    const root = mount(
      "<p>needle</p>" +
        `<div ${Object.keys(FIND_IGNORE)[0]}><span>needle</span></div>` +
        "<script>var needle = 1</script>" +
        "<style>.needle {}</style>" +
        "<textarea>needle</textarea>" +
        "<select><option>needle</option></select>" +
        '<input value="needle">' +
        "<div inert><p>needle</p></div>",
    )
    const ranges = findTextRanges(root, "needle")
    expect(ranges).toHaveLength(1)
    expect(ranges[0]!.startContainer.parentElement?.tagName).toBe("P")
  })

  it("leaves out text whose element is not drawn", () => {
    const root = mount('<p>needle</p><div class="collapsed"><span>needle</span></div>')
    // jsdom has no layout: the answer Chromium gives for a display: none subtree.
    root.querySelector<HTMLElement>(".collapsed span")!.checkVisibility = () => false
    expect(findTextRanges(root, "needle")).toHaveLength(1)
  })

  it("leaves out text directly inside a closed <details>, which draws only its summary", () => {
    // MDX writes a one-line <details> this way, and Chromium's checkVisibility
    // is true for the closed <details>, as its summary is drawn.
    const root = mount("<details><summary>s zzq</summary>zzq</details>")
    const closed = findTextRanges(root, "zzq")
    expect(closed.map((r) => r.startContainer.parentElement?.tagName)).toEqual(["SUMMARY"])
    root.querySelector("details")!.open = true
    expect(findTextRanges(root, "zzq")).toHaveLength(2)
  })

  it("gives ranges whose text is the match, in document order", () => {
    const root = mount(
      "<ul><li>one <b>needle</b></li><li>two needle<i>s</i></li></ul><pre>needle</pre>",
    )
    const ranges = findTextRanges(root, "needle")
    expect(texts(ranges)).toEqual(["needle", "needle", "needle"])
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]!.compareBoundaryPoints(Range.START_TO_START, ranges[i - 1]!)).toBe(1)
    }
    expect(texts(findTextRanges(root, "needles"))).toEqual(["needles"])
  })
})

describe("indexAtOrAfter", () => {
  it("picks the first match at or after the anchor, else the last, and none of none", () => {
    const root = mount("<p>needle</p><p>needle</p><p>needle</p>")
    const ranges = findTextRanges(root, "needle")
    expect(indexAtOrAfter(ranges, ranges[1]!)).toBe(1)
    expect(indexAtOrAfter([], ranges[0]!)).toBe(-1)

    const after = document.createRange()
    after.selectNodeContents(root)
    after.collapse(false)
    expect(indexAtOrAfter(ranges, after)).toBe(2)
  })

  it("starts over at the first when the anchor left the page", () => {
    const root = mount("<p>needle</p><p>needle</p>")
    const anchor = findTextRanges(root, "needle")[1]!
    root.remove()
    const again = mount("<p>needle</p><p>needle</p>")
    expect(indexAtOrAfter(findTextRanges(again, "needle"), anchor)).toBe(0)
  })
})

/** A rect in window coordinates, for jsdom, which has none. */
function box(top: number, left: number, width: number, height: number): DOMRect {
  const rect = {
    top,
    left,
    bottom: top + height,
    right: left + width,
    width,
    height,
    x: left,
    y: top,
  }
  return { ...rect, toJSON: () => rect }
}

/** Gives each range its box, as a browser lays it out: jsdom gives none. */
function withLayout(ranges: readonly Range[], rects: readonly DOMRect[]): void {
  ranges.forEach((range, i) => Reflect.set(range, "getBoundingClientRect", () => rects[i]!))
}

/** Where the find bar floats, over the top right of jsdom's 1024x768 window. */
const BAR = box(70, 600, 400, 35)

describe("firstMatchInView", () => {
  it("starts at the first match without layout, and has none of none", () => {
    const root = mount("<p>needle</p><p>needle</p>")
    expect(firstMatchInView(findTextRanges(root, "needle"))).toBe(0)
    expect(firstMatchInView([])).toBe(-1)
  })

  /** Four matches: above the view, under the bar, at `nextTop`, and 2000px down. */
  function matches(nextTop: number): Range[] {
    const root = mount("<p>needle</p><p>needle</p><p>needle</p><p>needle</p>")
    const ranges = findTextRanges(root, "needle")
    withLayout(ranges, [
      box(-40, 10, 50, 20),
      box(78, 900, 50, 20),
      box(nextTop, 10, 50, 20),
      box(2000, 10, 50, 20),
    ])
    return ranges
  }

  it("passes over a match above the view, and one under the find bar for the next on screen", () => {
    expect(firstMatchInView(matches(300), BAR)).toBe(2)
    // Nothing in the way: the match at the top of the view.
    expect(firstMatchInView(matches(300))).toBe(1)
  })

  it("keeps the match under the find bar when the next is off screen", () => {
    expect(firstMatchInView(matches(1000), BAR)).toBe(1)
  })

  it("counts a match above a pane that clips and scrolls as above the view", () => {
    const root = mount(
      '<div style="overflow-y: auto"><p>needle</p><p>needle</p></div><p>needle</p>',
    )
    const pane = root.firstElementChild as HTMLElement
    Reflect.set(pane, "getBoundingClientRect", () => box(100, 0, 1000, 400))
    Object.defineProperty(pane, "clientHeight", { value: 400 })
    const ranges = findTextRanges(root, "needle")
    // The first is scrolled above the pane's top, though still inside the window.
    withLayout(ranges, [box(60, 10, 50, 20), box(150, 10, 50, 20), box(600, 10, 50, 20)])
    expect(firstMatchInView(ranges)).toBe(1)
  })
})

describe("scrollRangeIntoView", () => {
  /**
   * A 400px-high pane at the top of the window, scrolled 500px, and a match
   * on its first line in view at `left`. The match moves as the pane scrolls.
   */
  function scrolledPane(left: number) {
    const root = mount('<div style="overflow-y: auto"><p>needle</p></div>')
    const pane = root.firstElementChild as HTMLElement
    let scrollTop = 500
    Object.defineProperties(pane, {
      clientHeight: { value: 400 },
      clientWidth: { value: 1000 },
      scrollHeight: { value: 3000 },
      scrollWidth: { value: 1000 },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value
        },
      },
    })
    Reflect.set(pane, "getBoundingClientRect", () => box(76, 0, 1000, 400))
    const range = findTextRanges(root, "needle")[0]!
    Reflect.set(range, "getBoundingClientRect", () => box(80 + 500 - scrollTop, left, 50, 20))
    return { range, scrollTop: () => scrollTop }
  }

  it("scrolls a match out from under the find bar, to the pane's middle", () => {
    const { range, scrollTop } = scrolledPane(900)
    scrollRangeIntoView(range, BAR)
    expect(range.getBoundingClientRect().top).toBe(76 + 200 - 10)
    expect(scrollTop()).toBe(500 - 186)
  })

  it("leaves a match on screen where it is", () => {
    const { range, scrollTop } = scrolledPane(10)
    scrollRangeIntoView(range, BAR)
    expect(scrollTop()).toBe(500)
  })

  it("scrolls a match far along a line sideways into view", () => {
    const root = mount('<pre style="overflow-x: auto">needle</pre>')
    const pre = root.firstElementChild as HTMLElement
    let scrollLeft = 0
    Object.defineProperties(pre, {
      clientHeight: { value: 40 },
      clientWidth: { value: 500 },
      scrollHeight: { value: 40 },
      scrollWidth: { value: 3000 },
      scrollLeft: {
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value
        },
      },
    })
    Reflect.set(pre, "getBoundingClientRect", () => box(300, 0, 500, 40))
    const range = findTextRanges(root, "needle")[0]!
    Reflect.set(range, "getBoundingClientRect", () => box(310, 2400 - scrollLeft, 50, 20))
    scrollRangeIntoView(range)
    const { left, right } = range.getBoundingClientRect()
    expect(left).toBeGreaterThanOrEqual(0)
    expect(right).toBeLessThanOrEqual(500)
  })
})

/** A stand-in for the CSS Custom Highlight API's Highlight, which jsdom lacks. */
class FakeHighlight extends Set<Range> {
  priority = 0
}

/** Installs a highlight registry for `check`, and takes it away after. */
function withHighlights(check: (registry: Map<string, FakeHighlight>) => void): void {
  const registry = new Map<string, FakeHighlight>()
  Reflect.set(CSS, "highlights", registry)
  Reflect.set(globalThis, "Highlight", FakeHighlight)
  try {
    check(registry)
  } finally {
    Reflect.deleteProperty(CSS, "highlights")
    Reflect.deleteProperty(globalThis, "Highlight")
  }
}

describe("paintHighlights", () => {
  it("paints every match, and the current one over them, and clearHighlights takes both away", () => {
    withHighlights((registry) => {
      const root = mount("<p>needle</p><p>needle</p><p>needle</p>")
      const ranges = findTextRanges(root, "needle")
      paintHighlights(ranges, 1)
      expect([...registry.get(FIND_MATCH_HIGHLIGHT)!]).toEqual(ranges)
      const active = registry.get(FIND_ACTIVE_HIGHLIGHT)!
      expect([...active]).toEqual([ranges[1]!])
      expect(active.priority).toBeGreaterThan(registry.get(FIND_MATCH_HIGHLIGHT)!.priority)

      // No current match: the matches, and nothing over them.
      paintHighlights(ranges, -1)
      expect(registry.get(FIND_MATCH_HIGHLIGHT)!.size).toBe(3)
      expect(registry.get(FIND_ACTIVE_HIGHLIGHT)!.size).toBe(0)

      clearHighlights()
      expect([...registry.keys()]).toEqual([])
    })
  })

  it("paints nothing, and throws nothing, without the Highlight API", () => {
    const root = mount("<p>needle</p>")
    expect(() => paintHighlights(findTextRanges(root, "needle"), 0)).not.toThrow()
    expect(() => clearHighlights()).not.toThrow()
  })
})
