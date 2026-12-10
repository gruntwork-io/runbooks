export const LOG_MATCH_HIGHLIGHT = "runbooks-log-match"

export const LOG_ACTIVE_HIGHLIGHT = "runbooks-log-active"

const painted = new Map<object, { readonly ranges: Range[]; readonly current: Range | null }>()

const registry = (): HighlightRegistry | null =>
  typeof CSS !== "undefined" && CSS.highlights !== undefined && typeof Highlight === "function"
    ? CSS.highlights
    : null

function repaint(): void {
  const highlights = registry()
  if (highlights === null) return
  if (painted.size === 0) {
    highlights.delete(LOG_MATCH_HIGHLIGHT)
    highlights.delete(LOG_ACTIVE_HIGHLIGHT)
    return
  }
  const all = new Highlight()
  const active = new Highlight()
  active.priority = 1
  for (const { ranges, current } of painted.values()) {
    for (const range of ranges) all.add(range)
    if (current !== null) active.add(current)
  }
  highlights.set(LOG_MATCH_HIGHLIGHT, all)
  highlights.set(LOG_ACTIVE_HIGHLIGHT, active)
}

export function paintLogMatches(owner: object, ranges: Range[], current: Range | null): void {
  painted.set(owner, { ranges, current })
  repaint()
}

export function clearLogMatches(owner: object): void {
  if (painted.delete(owner)) repaint()
}

export function textRange(el: Element, start: number, end: number): Range | null {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const nodes: { readonly node: Text; readonly start: number }[] = []
  let length = 0
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue
    nodes.push({ node, start: length })
    length += node.data.length
  }
  if (nodes.length === 0 || end > length) return null
  const locate = (offset: number, atEnd: boolean) => {
    for (let i = nodes.length - 1; i > 0; i--) {
      const { node, start: from } = nodes[i]!
      if (atEnd ? from < offset : from <= offset) return { node, offset: offset - from }
    }
    return { node: nodes[0]!.node, offset }
  }
  const from = locate(start, false)
  const to = locate(end, true)
  const range = el.ownerDocument.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(to.node, to.offset)
  return range
}
