/** Electron's webContents.findInPage counts the bar's own input as a match, and clears focus. */
import { scrollPaddingTopOf } from "../scrolling.ts"

export const FIND_MATCH_HIGHLIGHT = "runbooks-find-match"
export const FIND_ACTIVE_HIGHLIGHT = "runbooks-find-active"

const IGNORE_ATTRIBUTE = "data-find-ignore"

export const FIND_IGNORE = { [IGNORE_ATTRIBUTE]: "" } as const

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "SELECT"])

export const BLOCK_SELECTOR = [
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

function queryPattern(query: string): RegExp | null {
  if (!query.trim()) return null
  const source = query.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/\s+/g, "\\s+")
  return new RegExp(source, "giu")
}

interface TextRun {
  text: string
  readonly nodes: { readonly node: Text; readonly start: number }[]
}

function locate(run: TextRun, offset: number, end: boolean): { node: Text; offset: number } {
  const { nodes } = run
  for (let i = nodes.length - 1; i >= 0; i--) {
    const { node, start } = nodes[i]!
    if (end ? start < offset : start <= offset) return { node, offset: offset - start }
  }
  return { node: nodes[0]!.node, offset: 0 }
}

function rangeInRun(run: TextRun, start: number, end: number): Range {
  const from = locate(run, start, false)
  const to = locate(run, end, true)
  const range = run.nodes[0]!.node.ownerDocument.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(to.node, to.offset)
  return range
}

export function isDrawn(el: Element): boolean {
  return typeof el.checkVisibility === "function"
    ? el.checkVisibility({ visibilityProperty: true })
    : true
}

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

export function indexAtOrAfter(ranges: readonly Range[], anchor: Range): number {
  if (ranges.length === 0) return -1
  for (const [i, range] of ranges.entries()) {
    try {
      if (range.compareBoundaryPoints(Range.START_TO_START, anchor) >= 0) return i
    } catch {
      return 0
    }
  }
  return ranges.length - 1
}

export interface Box {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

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

interface Span {
  readonly top: number
  readonly bottom: number
}

function visibleSpan(el: Element | null, cache: Map<Element, Span>): Span {
  if (!el) return { top: 0, bottom: window.innerHeight || document.documentElement.clientHeight }
  const cached = cache.get(el)
  if (cached) return cached
  const outer = visibleSpan(el.parentElement, cache)
  let span = outer
  if (getComputedStyle(el).overflowY !== "visible") {
    const top = el.getBoundingClientRect().top + el.clientTop
    span = {
      top: Math.max(outer.top, top + scrollPaddingTopOf(el)),
      bottom: Math.min(outer.bottom, top + el.clientHeight),
    }
  }
  cache.set(el, span)
  return span
}

function rectOf(range: Range): DOMRect | null {
  return typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null
}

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

function scrolls(el: Element, axis: "x" | "y"): boolean {
  const style = getComputedStyle(el)
  const overflow = axis === "x" ? style.overflowX : style.overflowY
  if (overflow !== "auto" && overflow !== "scroll") return false
  return axis === "x" ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight
}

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
    const inset = scrollPaddingTopOf(el)
    const top = box.top + el.clientTop + inset
    const height = el.clientHeight - inset
    const left = box.left + el.clientLeft
    if (scrollY && (rect.top < top || rect.bottom > top + height || covered(rect, obstruction))) {
      el.scrollTop += (rect.top + rect.bottom) / 2 - (top + height / 2)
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

function highlightRegistry(): HighlightRegistry | null {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function"
    ? CSS.highlights
    : null
}

export function paintHighlights(ranges: readonly Range[], current: number): void {
  const registry = highlightRegistry()
  if (!registry) return
  // One add() each: thousands of ranges spread into the constructor can pass the argument limit.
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
