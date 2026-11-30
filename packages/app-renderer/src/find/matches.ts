/**
 * Find in page's matching, highlighting and scrolling, over the page as it
 * is drawn, as today's app does them (web/src/lib/findInPage.ts).
 *
 * Electron's webContents.findInPage can't back an in-page find bar: Chromium
 * counts the text in the bar's own input as a match, and every call clears
 * the focused element, so keys typed after a search are lost. The window
 * matches text itself instead and paints the matches with the CSS Custom
 * Highlight API, which moves neither focus nor the selection.
 */

/** CSS.highlights names; find.css styles them with ::highlight(). */
export const FIND_MATCH_HIGHLIGHT = "runbooks-find-match"
export const FIND_ACTIVE_HIGHLIGHT = "runbooks-find-active"

const IGNORE_ATTRIBUTE = "data-find-ignore"

/**
 * Props that leave an element's text out of find in page: the find bar
 * itself, and the window's own words, such as the header and the page bar,
 * which are always on screen and would otherwise be where every search that
 * matches them starts.
 */
export const FIND_IGNORE = { [IGNORE_ATTRIBUTE]: "" } as const

/** Elements whose text is never shown as page text, or can't hold a match. */
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "SELECT"])

/**
 * Elements that start a new line of text. A match may span inline elements
 * (a highlighted code token, inline code, bold text) but not these, so "foo"
 * in one paragraph and "bar" in the next never make a "foobar" match. A tag
 * list rather than computed styles, which would be far slower.
 */
const BLOCK_SELECTOR = [
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "button",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "legend",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
].join(",")

/**
 * The pattern for `query`, or null for a blank one: in any case, each
 * character as written, but a run of whitespace matches any run of
 * whitespace, as text nodes keep the line breaks and repeated spaces that
 * draw as one space.
 */
function queryPattern(query: string): RegExp | null {
  if (!query.trim()) return null
  const source = query.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/\s+/g, "\\s+")
  return new RegExp(source, "giu")
}

/** The text of a run of text nodes, as a search reads it. */
interface TextRun {
  text: string
  /** Each text node in the run, and the offset of its first character in `text`. */
  readonly nodes: { readonly node: Text; readonly start: number }[]
}

/**
 * The text node holding `offset` of `run`; `end` picks the node a match ends
 * in. `run` has text, so it has at least one node.
 */
function locate(run: TextRun, offset: number, end: boolean): { node: Text; offset: number } {
  const { nodes } = run
  for (let i = nodes.length - 1; i >= 0; i--) {
    const { node, start } = nodes[i]!
    if (end ? start < offset : start <= offset) return { node, offset: offset - start }
  }
  return { node: nodes[0]!.node, offset: 0 }
}

/** A Range over characters `start` to `end` of `run`'s text, which is not empty. */
function rangeInRun(run: TextRun, start: number, end: number): Range {
  const from = locate(run, start, false)
  const to = locate(run, end, true)
  const range = run.nodes[0]!.node.ownerDocument.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(to.node, to.offset)
  return range
}

/**
 * Whether `el` is drawn, as find in page and the command palette's Jump to
 * section ask: not when it is `hidden`, display: none, in a closed
 * `<details>` past its `<summary>`, or visibility: hidden, as Chromium's
 * `checkVisibility` says. A closed `<details>` keeps its content's layout
 * box (content-visibility), so a box says nothing. jsdom has no
 * checkVisibility; every element is drawn there.
 */
export function isDrawn(el: Element): boolean {
  return typeof el.checkVisibility === "function"
    ? el.checkVisibility({ visibilityProperty: true })
    : true
}

/**
 * Every match of `query` in the text drawn under `root`, in document order,
 * as live Ranges. Text that isn't drawn (`hidden`, display: none, a closed
 * `<details>`, visibility: hidden, inert) is left out, as are form fields'
 * values, which aren't text nodes, and what FIND_IGNORE marks. A page the
 * window hides is `hidden`, so a search covers the page shown and what is
 * outside every page.
 */
export function findTextRanges(root: Node, query: string): Range[] {
  const pattern = queryPattern(query)
  if (!pattern) return []
  const doc = root.ownerDocument ?? document

  const visible = new Map<Element, boolean>()
  const isVisible = (el: Element): boolean => {
    let result = visible.get(el)
    if (result === undefined) {
      result = isDrawn(el)
      visible.set(el, result)
    }
    return result
  }
  // A closed <details> draws only its summary, so checkVisibility is true for
  // it: text directly inside it, outside any element, isn't drawn.
  const drawsTextIn = (parent: Element): boolean =>
    !(parent.tagName === "DETAILS" && !parent.hasAttribute("open")) && isVisible(parent)
  const containers = new Map<Element, Element | null>()
  const containerOf = (el: Element): Element | null => {
    let container = containers.get(el)
    if (container === undefined) {
      container = el.closest(BLOCK_SELECTOR)
      containers.set(el, container)
    }
    return container
  }

  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT
      if (
        SKIP_TAGS.has(node.tagName) ||
        node.hasAttribute("inert") ||
        node.hasAttribute(IGNORE_ATTRIBUTE)
      ) {
        return NodeFilter.FILTER_REJECT
      }
      // Line breaks and block elements surface, as they end the current run.
      return node.tagName === "BR" || node.matches(BLOCK_SELECTOR)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP
    },
  })

  const ranges: Range[] = []
  let run: TextRun = { text: "", nodes: [] }
  let runContainer: Element | null = null

  const flush = () => {
    if (run.text) {
      pattern.lastIndex = 0
      for (let m = pattern.exec(run.text); m; m = pattern.exec(run.text)) {
        ranges.push(rangeInRun(run, m.index, m.index + m[0].length))
      }
    }
    run = { text: "", nodes: [] }
  }

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) {
      flush()
      continue
    }
    const parent = node.parentElement
    if (!parent || !node.data || !drawsTextIn(parent)) continue
    const container = containerOf(parent)
    if (container !== runContainer) {
      flush()
      runContainer = container
    }
    run.nodes.push({ node, start: run.text.length })
    run.text += node.data
  }
  flush()
  return ranges
}

/**
 * The index of the first match at or after `anchor`'s start, so a new search
 * or a recount carries on from the current match. The last match, the
 * nearest one, when `anchor` is past all of them; -1 when there are none.
 */
export function indexAtOrAfter(ranges: readonly Range[], anchor: Range): number {
  if (ranges.length === 0) return -1
  for (const [i, range] of ranges.entries()) {
    try {
      if (range.compareBoundaryPoints(Range.START_TO_START, anchor) >= 0) return i
    } catch {
      // The anchor's node left the document.
      return 0
    }
  }
  return ranges.length - 1
}

/** A rectangle in window coordinates. A DOMRect is one. */
export interface Box {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

/**
 * Whether `rect` is under `obstruction`: something that floats over the
 * page, as the find bar does, so a match there is on screen but hidden.
 */
function covered(rect: Box, obstruction: Box | undefined): boolean {
  if (
    !obstruction ||
    obstruction.bottom <= obstruction.top ||
    obstruction.right <= obstruction.left
  )
    return false
  return (
    rect.top < obstruction.bottom &&
    rect.bottom > obstruction.top &&
    rect.left < obstruction.right &&
    rect.right > obstruction.left
  )
}

/** A stretch of the window's height. */
interface Span {
  readonly top: number
  readonly bottom: number
}

/**
 * The stretch of the window's height where `el`'s content can show: the
 * viewport's, cut down by `el` and each ancestor that clips its overflow
 * vertically (the runbook's pane scrolls on its own). `cache` saves work
 * across calls in one pass.
 */
function visibleSpan(el: Element | null, cache: Map<Element, Span>): Span {
  if (!el) return { top: 0, bottom: window.innerHeight || document.documentElement.clientHeight }
  const cached = cache.get(el)
  if (cached) return cached
  const outer = visibleSpan(el.parentElement, cache)
  let span = outer
  if (getComputedStyle(el).overflowY !== "visible") {
    const top = el.getBoundingClientRect().top + el.clientTop
    span = { top: Math.max(outer.top, top), bottom: Math.min(outer.bottom, top + el.clientHeight) }
  }
  cache.set(el, span)
  return span
}

/** Range.getBoundingClientRect, which jsdom doesn't implement. */
function rectOf(range: Range): DOMRect | null {
  return typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null
}

/**
 * Where a new search starts: the first match that is in view or below it,
 * else the first match, so a search doesn't pull the reader of a long
 * runbook away from where they are. A match under `obstruction` (the find
 * bar) gives way to the next match when that one is on screen, so the
 * search starts on a match the reader sees without the page moving.
 */
export function firstMatchInView(ranges: readonly Range[], obstruction?: Box): number {
  if (ranges.length === 0) return -1
  const cache = new Map<Element, Span>()
  let hidden = -1
  for (const [i, range] of ranges.entries()) {
    const rect = rectOf(range)
    if (!rect) return 0
    const span = visibleSpan(range.startContainer.parentElement, cache)
    if (rect.bottom <= span.top) continue
    if (!covered(rect, obstruction)) return hidden >= 0 && rect.top >= span.bottom ? hidden : i
    if (hidden < 0) hidden = i
  }
  return Math.max(hidden, 0)
}

/** Whether a scroll container scrolls along `axis`. */
function scrolls(el: Element, axis: "x" | "y"): boolean {
  const style = getComputedStyle(el)
  const overflow = axis === "x" ? style.overflowX : style.overflowY
  if (overflow !== "auto" && overflow !== "scroll") return false
  return axis === "x" ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight
}

/**
 * Scroll `range` into the middle of each scroll container it sits in, but
 * only where it is out of view or under `obstruction` (the find bar), so
 * stepping between matches on screen doesn't move the page. It works on the
 * range itself, not its element, so a match far along a long code line
 * scrolls into view sideways too.
 */
export function scrollRangeIntoView(range: Range, obstruction?: Box): void {
  const parent = range.startContainer.parentElement
  if (!rectOf(range)) {
    parent?.scrollIntoView({ block: "center", inline: "nearest" })
    return
  }
  for (let el = parent; el; el = el.parentElement) {
    const scrollY = scrolls(el, "y")
    const scrollX = scrolls(el, "x")
    if (!scrollY && !scrollX) continue
    const rect = range.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    const top = box.top + el.clientTop
    const left = box.left + el.clientLeft
    if (
      scrollY &&
      (rect.top < top || rect.bottom > top + el.clientHeight || covered(rect, obstruction))
    ) {
      el.scrollTop += (rect.top + rect.bottom) / 2 - (top + el.clientHeight / 2)
    }
    if (scrollX && (rect.left < left || rect.right > left + el.clientWidth)) {
      el.scrollLeft += (rect.left + rect.right) / 2 - (left + el.clientWidth / 2)
    }
  }
  const rect = range.getBoundingClientRect()
  if (rect.top < 0 || rect.bottom > window.innerHeight || covered(rect, obstruction)) {
    window.scrollBy({ top: (rect.top + rect.bottom) / 2 - window.innerHeight / 2 })
  }
}

/** The page's highlight registry, where the Custom Highlight API exists (not in jsdom). */
function highlightRegistry(): HighlightRegistry | null {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function"
    ? CSS.highlights
    : null
}

/** Paints every match, and the current one over the rest. */
export function paintHighlights(ranges: readonly Range[], current: number): void {
  const registry = highlightRegistry()
  if (!registry) return
  // add() one at a time: thousands of ranges spread into the constructor
  // can pass the argument limit.
  const all = new Highlight()
  for (const range of ranges) all.add(range)
  const active = new Highlight()
  const currentRange = ranges[current]
  if (currentRange) active.add(currentRange)
  active.priority = 1
  registry.set(FIND_MATCH_HIGHLIGHT, all)
  registry.set(FIND_ACTIVE_HIGHLIGHT, active)
}

export function clearHighlights(): void {
  const registry = highlightRegistry()
  registry?.delete(FIND_MATCH_HIGHLIGHT)
  registry?.delete(FIND_ACTIVE_HIGHLIGHT)
}
