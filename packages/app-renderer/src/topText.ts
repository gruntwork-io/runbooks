interface View {
  readonly top: number
  readonly bottom: number
}

// Below this, measured in turn: a child out of the flow or beside another can end above earlier ones.
const BISECTED_FROM = 16

export type TopText = (scroller: HTMLElement) => Range | undefined

function boxOf(node: Node): DOMRect | undefined {
  if (!(node instanceof Element || node instanceof Text)) return
  if (node instanceof Element && node.matches(".page-bar")) return
  let box = node instanceof Element ? node.getBoundingClientRect() : undefined
  if (box === undefined || box.height === 0) {
    const contents = node.ownerDocument!.createRange()
    contents.selectNodeContents(node)
    box = contents.getBoundingClientRect()
  }
  return box.height > 0 ? box : undefined
}

function firstCharacter(text: Text, view: View): Range | undefined {
  let low = 0
  let high = text.length
  let found: Range | undefined
  let foundTop = 0
  while (low < high) {
    const middle = (low + high) >> 1
    let at = middle
    while (at < high && /\s/.test(text.data[at]!)) at++
    if (at === high) {
      high = middle
      continue
    }
    const character = text.ownerDocument.createRange()
    character.setStart(text, at)
    character.setEnd(text, at + 1)
    const { top, bottom } = character.getBoundingClientRect()
    if ((top + bottom) / 2 > view.top) {
      found = character
      foundTop = top
      high = middle
    } else low = at + 1
  }
  return foundTop < view.bottom ? found : undefined
}

function firstTextIn(node: Node, view: View): Range | undefined {
  if (node instanceof Text) return firstCharacter(node, view)
  const nodes = node.childNodes
  let low = 0
  let high = nodes.length < BISECTED_FROM ? 0 : nodes.length
  while (low < high) {
    const middle = (low + high) >> 1
    let at = middle
    let box: DOMRect | undefined
    while (at < high && (box = boxOf(nodes[at]!)) === undefined) at++
    if (box === undefined || box.bottom > view.top) high = middle
    else low = at + 1
  }
  for (let at = low; at < nodes.length; at++) {
    const child = nodes[at]!
    const box = boxOf(child)
    if (box === undefined || box.bottom <= view.top) continue
    if (box.top >= view.bottom) break
    const found = firstTextIn(child, {
      top: Math.max(view.top, box.top),
      bottom: Math.min(view.bottom, box.bottom),
    })
    if (found !== undefined) return found
  }
  return undefined
}

export function trackTopText(): TopText {
  let last: Range | undefined
  return (scroller) => {
    const view = scroller.getBoundingClientRect()
    let line = view.top
    for (const bar of scroller.querySelectorAll(".page-bar")) {
      const { top, bottom } = bar.getBoundingClientRect()
      if (top <= view.top + 1) line = Math.max(line, bottom)
    }
    const found = firstTextIn(scroller, { top: line, bottom: view.bottom })
    if (found === undefined) return
    if (last?.getBoundingClientRect().top !== found.getBoundingClientRect().top) last = found
    return last
  }
}
