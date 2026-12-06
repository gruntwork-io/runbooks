/**
 * An upper bound on the instructions a Go pattern compiles to, from its
 * text, before it is compiled.
 *
 * re2js compiles a pattern in one step, and the compile of a large one
 * costs time and memory in proportion to its size, up to 800 ms and 900 MB
 * for what RE2's own parse accepts. Its package exports neither its parser
 * nor its parse tree, so the size can't be read from a tree as RE2 reads
 * it. This reads the text instead, with the few rules that decide a size:
 * an atom (a character, an escape, a class) is an instruction; a group is
 * what it holds, and two more when it captures; each `|` is one more; a
 * repeat of an atom or a group makes a copy of it for each repetition,
 * plus one for each that is optional, and a star or plus makes one more.
 * Repeats multiply as they nest, as RE2's do.
 *
 * It counts each form generously, so that it is never under what RE2
 * compiles, and reads the text as RE2 does where that changes the count:
 * a class, an escape, `\Q...\E`, and a brace that is no repeat. A pattern
 * RE2 refuses to parse is bounded all the same, by what it reads as; the
 * compile reports the syntax.
 */

/** A frame of the pattern's groups: the branches finished so far, and the one being read. */
interface Frame {
  /** The instructions of each finished branch, and one more for each `|`. */
  done: number
  /** The instructions of the branch being read. */
  run: number
  /** The instructions of the atom or group last read, which a repeat copies. */
  last: number
  /** Two instructions more, as a capture group makes them. */
  readonly capturing: boolean
}

const frame = (capturing: boolean): Frame => ({ done: 0, run: 0, last: 0, capturing })

/** A repeat, `{n}`, `{n,}` or `{n,m}`, at the start of `text`: its least and greatest counts. */
const REPEAT = /^\{(\d+)(?:(,)(\d*))?\}/

/** The end of the class that starts at `from` in `pattern`, `[`: after its `]`, or the end of the text. */
function classEnd(pattern: string, from: number): number {
  let at = from + 1
  if (pattern[at] === "^") at++
  // A `]` that comes first is a character of the class.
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

/** The end of the group that opens at `from`, `(`, and whether it captures. */
function groupStart(pattern: string, from: number): { next: number; capturing: boolean } | "flags" {
  if (pattern[from + 1] !== "?") return { next: from + 1, capturing: true }
  const named = /^\(\?P?<[^>]*>/.exec(pattern.slice(from, from + 130))
  if (named !== null) return { next: from + named[0].length, capturing: true }
  const flags = /^\(\?[a-zA-Z-]*([:)])/.exec(pattern.slice(from, from + 40))
  if (flags?.[1] === ")") return "flags"
  if (flags?.[1] === ":") return { next: from + flags[0].length, capturing: false }
  return { next: from + 2, capturing: false }
}

/**
 * At least as many instructions as `pattern` compiles to, counted from its
 * text (see the top of this file): never fewer, and as many as twice for
 * most patterns. RE2 merges an alternation of single characters into one
 * class, which this counts branch by branch: up to about five times for it,
 * and more as such repeats nest inside each other.
 */
export function programBound(pattern: string): number {
  const frames: Frame[] = [frame(false)]
  const top = (): Frame => frames[frames.length - 1]!
  const atom = (size: number) => {
    top().run += size
    top().last = size
  }
  /** Ends the group on top: it is an atom of its own size in the group below. */
  const close = () => {
    const group = frames.pop()!
    atom(group.done + group.run + (group.capturing ? 2 : 0))
  }
  let at = 0
  while (at < pattern.length) {
    const char = pattern[at]!
    if (char === "\\") {
      const next = pattern[at + 1]
      if (next === "Q") {
        // Each character up to `\E` is an atom, and a repeat copies the last.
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
        // A one-letter escape, or the start of an octal or `\pL`: the rest are atoms of their own.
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
        top().last = 0
      } else {
        frames.push(frame(start.capturing))
        at = start.next
      }
    } else if (char === ")") {
      if (frames.length > 1) close()
      else atom(1)
      at++
    } else if (char === "|") {
      top().done += top().run + 1
      top().run = 0
      top().last = 0
      at++
    } else if (char === "*" || char === "+" || char === "?") {
      // The operand once, and one or two instructions more; a lazy `?` after it adds none.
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
        // A copy for each repetition, an instruction for each that is optional, and one for an open end.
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
  // The match, the fail and a no-op come with any pattern, an empty one included.
  return top().done + top().run + 3
}
