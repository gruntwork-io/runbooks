/** Workaround: re2js 2.10 exports no parser or parse tree, so the size is read from the text (https://github.com/le0pard/re2js/blob/2.10.0/src/index.js#L467-L480). */

interface Frame {
  done: number
  run: number
  last: number
  readonly capturing: boolean
}

const sizeOf = ({ done, run }: Frame): number => done + Math.max(run, 1)

const frame = (capturing: boolean): Frame => ({ done: 0, run: 0, last: 0, capturing })

const REPEAT = /^\{(\d+)(?:(,)(\d*))?\}/

function classEnd(pattern: string, from: number): number {
  let at = from + 1
  if (pattern[at] === "^") at++
  if (pattern[at] === "]") at++
  while (at < pattern.length && pattern[at] !== "]") {
    if (pattern[at] === "\\") at += 2
    else if (pattern[at] === "[" && pattern[at + 1] === ":") {
      const close = pattern.indexOf(":]", at + 2)
      at = close === -1 ? pattern.length : close + 2
    } else at++
  }
  return Math.min(at + 1, pattern.length)
}

function groupStart(pattern: string, from: number): { next: number; capturing: boolean } | "flags" {
  if (pattern[from + 1] !== "?") return { next: from + 1, capturing: true }
  const named = /^\(\?P?<[^>]*>/.exec(pattern.slice(from, from + 130))
  if (named !== null) return { next: from + named[0].length, capturing: true }
  const flags = /^\(\?[a-zA-Z-]*([:)])/.exec(pattern.slice(from))
  if (flags?.[1] === ")") return "flags"
  if (flags?.[1] === ":") return { next: from + flags[0].length, capturing: false }
  return { next: from + 2, capturing: false }
}

export function programBound(pattern: string): number {
  const frames: Frame[] = [frame(false)]
  const top = (): Frame => frames[frames.length - 1]!
  const atom = (size: number) => {
    top().run += size
    top().last = size
  }
  const close = () => {
    const group = frames.pop()!
    atom(sizeOf(group) + (group.capturing ? 2 : 0))
  }
  let at = 0
  while (at < pattern.length) {
    const char = pattern[at]!
    if (char === "\\") {
      const next = pattern[at + 1]
      if (next === "Q") {
        const end = pattern.indexOf("\\E", at + 2)
        const stop = end === -1 ? pattern.length : end
        if (stop > at + 2) {
          top().run += stop - at - 2
          top().last = 1
        }
        at = end === -1 ? pattern.length : end + 2
      } else if ((next === "p" || next === "P" || next === "x") && pattern[at + 2] === "{") {
        const end = pattern.indexOf("}", at + 3)
        at = end === -1 ? pattern.length : end + 1
        atom(1)
      } else {
        at += next === "p" || next === "P" ? 3 : 2
        atom(1)
      }
    } else if (char === "[") {
      at = classEnd(pattern, at)
      atom(1)
    } else if (char === "(") {
      const start = groupStart(pattern, at)
      if (start === "flags") {
        at = pattern.indexOf(")", at) + 1
      } else {
        frames.push(frame(start.capturing))
        at = start.next
      }
    } else if (char === ")") {
      if (frames.length > 1) close()
      else atom(1)
      at++
    } else if (char === "|") {
      top().done = sizeOf(top()) + 1
      top().run = 0
      top().last = 0
      at++
    } else if (char === "*" || char === "+" || char === "?") {
      top().run += 2
      top().last += 2
      at++
      if (pattern[at] === "?") at++
    } else if (char === "{") {
      const repeat = REPEAT.exec(pattern.slice(at, at + 40))
      if (repeat === null) {
        atom(1)
        at++
      } else {
        const least = Number(repeat[1])
        const most =
          repeat[2] === undefined ? least : repeat[3] === "" ? least + 1 : Number(repeat[3])
        const copies = Math.max(least, most, 1)
        const size = top().last * copies + copies + 1
        top().run += size - top().last
        top().last = size
        at += repeat[0].length
        if (pattern[at] === "?") at++
      }
    } else {
      atom(1)
      at++
    }
  }
  while (frames.length > 1) close()
  return sizeOf(top()) + 3
}
