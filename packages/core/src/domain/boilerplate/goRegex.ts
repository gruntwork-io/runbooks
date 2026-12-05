/**
 * Go regular expressions in JavaScript.
 *
 * Boilerplate compiles a `regex(...)` rule's pattern with Go's regexp package
 * (RE2 syntax). The form checks the same pattern with a JavaScript RegExp, so
 * this rewrites the RE2 syntax JavaScript spells differently, and refuses what
 * Go doesn't support (lookarounds, backreferences), which Boilerplate would
 * refuse when it renders. Both engines then search the value unanchored, as
 * Go's MatchString does.
 *
 * What it does not give is RE2's running time. A RegExp backtracks, so a
 * pattern such as `^(a+)+$` takes time that doubles with each character of a
 * value it doesn't match, where Go's engine takes time in proportion to the
 * value. What bounds a pattern here is its length (`MAX_PATTERN_CHARS`) and
 * its repeat counts (`MAX_REPEAT`), not how long it takes to match.
 */
import { Option, Result } from "effect"
import { MAX_PATTERN_CHARS, RegexRule } from "@runbooks/blocks-core/form"

/** The most a `{n,m}` repeat may count, as Go allows. */
export const MAX_REPEAT = 1_000

// Characters JavaScript's `u` mode lets a backslash escape. Go lets a backslash
// escape any ASCII punctuation, so other escaped punctuation becomes the bare
// character (or `\-` inside a character class).
const JS_SYNTAX_CHARACTERS = new Set("^$\\.*+?()[]{}|/")

const POSIX_CLASSES: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: "\\t ",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`\\{-~",
  space: "\\t\\n\\v\\f\\r ",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
}

/** What the engine says is wrong with a pattern, without the pattern it quotes. */
const reasonOf = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err)
  const at = message.lastIndexOf(": ")
  return (at === -1 ? message : message.slice(at + 2)).slice(0, 200)
}

/** `pattern` as a JavaScript RegExp, or why it can't be one. */
export function compileGoRegex(pattern: string): Result.Result<RegExp, string> {
  const leadingFlags = /^\(\?([imsU]+)\)/.exec(pattern)
  let flags = "u"
  if (leadingFlags) {
    for (const flag of new Set(leadingFlags[1])) {
      if (flag === "U") return Result.fail("the U (ungreedy) flag has no JavaScript equivalent")
      flags += flag
    }
  }
  const source = translate(pattern.slice(leadingFlags?.[0].length ?? 0))
  if (Result.isFailure(source)) return Result.fail(source.failure)
  try {
    return Result.succeed(new RegExp(source.success, flags))
  } catch (err) {
    return Result.fail(reasonOf(err))
  }
}

/** A `{n}`, `{n,}` or `{n,m}` repeat at `from` in `chars`: its length in code points and its counts. */
function repeatAt(
  chars: ReadonlyArray<string>,
  from: number,
): { readonly length: number; readonly counts: ReadonlyArray<number> } | undefined {
  const digits = (start: number): number => {
    let end = start
    while (end < chars.length && chars[end]! >= "0" && chars[end]! <= "9") end++
    return end
  }
  const minEnd = digits(from + 1)
  if (minEnd === from + 1) return undefined
  const counts = [Number(chars.slice(from + 1, minEnd).join(""))]
  let end = minEnd
  if (chars[end] === ",") {
    const maxEnd = digits(end + 1)
    if (maxEnd > end + 1) counts.push(Number(chars.slice(end + 1, maxEnd).join("")))
    end = maxEnd
  }
  return chars[end] === "}" ? { length: end + 1 - from, counts } : undefined
}

function translate(pattern: string): Result.Result<string, string> {
  // By code point, as Go reads a pattern by rune
  const chars = Array.from(pattern)
  let out = ""
  let inClass = false
  // Index of the first character of the class body (after `[` or `[^`), where `]` is literal in Go
  let classBodyStart = -1

  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!

    if (char === "\\") {
      const next = chars[i + 1]
      if (next === undefined) return Result.fail("trailing backslash at end of expression")
      i++
      if (next === "Q") {
        // \Q...\E: everything up to \E (or the end) is literal
        let literal = ""
        let j = i + 1
        for (; j < chars.length; j++) {
          if (chars[j] === "\\" && chars[j + 1] === "E") break
          literal += chars[j]
        }
        out += escapeLiteral(literal, inClass)
        i = j < chars.length ? j + 1 : j
        continue
      }
      if (/[1-9]/.test(next))
        return Result.fail("Go doesn't support backreferences such as \\" + next)
      if (!inClass && next === "A") {
        out += "(?<![\\s\\S])"
        continue
      }
      if (!inClass && next === "z") {
        out += "(?![\\s\\S])"
        continue
      }
      if (next === "x" && chars[i + 1] === "{") {
        const close = chars.indexOf("}", i + 2)
        if (close === -1) return Result.fail("missing } after \\x{")
        out += `\\u{${chars.slice(i + 2, close).join("")}}`
        i = close
        continue
      }
      if (next === "p" || next === "P") {
        let name: string
        if (chars[i + 1] === "{") {
          const close = chars.indexOf("}", i + 2)
          if (close === -1) return Result.fail(`missing } after \\${next}{`)
          name = chars.slice(i + 2, close).join("")
          i = close
        } else {
          name = chars[i + 1] ?? ""
          i++
        }
        let negated = next === "P"
        if (name.startsWith("^")) {
          negated = !negated
          name = name.slice(1)
        }
        // One or two letters name a general category (L, Lu, Nd); longer names are scripts (Greek)
        const property = name.length <= 2 ? name : `Script=${name}`
        out += `\\${negated ? "P" : "p"}{${property}}`
        continue
      }
      if (/[!-/:-@[-`{-~]/.test(next)) {
        if (JS_SYNTAX_CHARACTERS.has(next) || (inClass && next === "-")) out += "\\" + next
        else out += next
        continue
      }
      out += "\\" + next
      continue
    }

    if (inClass) {
      if (char === "[" && chars[i + 1] === ":") {
        const close = chars.indexOf(":", i + 2)
        const name = close === -1 ? undefined : chars.slice(i + 2, close).join("")
        if (name !== undefined && chars[close + 1] === "]" && POSIX_CLASSES[name]) {
          out += POSIX_CLASSES[name]
          i = close + 1
          continue
        }
      }
      if (char === "]" && i === classBodyStart) {
        out += "\\]"
        continue
      }
      if (char === "]") inClass = false
      out += char
      continue
    }

    if (char === "[") {
      inClass = true
      out += char
      if (chars[i + 1] === "^") {
        out += "^"
        i++
      }
      classBodyStart = i + 1
      continue
    }

    if (char === "(" && chars[i + 1] === "?") {
      const rest = chars.slice(i + 2, i + 4).join("")
      if (rest.startsWith("=") || rest.startsWith("!") || rest === "<=" || rest === "<!")
        return Result.fail("Go doesn't support lookahead or lookbehind")
      if (rest.startsWith("P<")) {
        out += "(?<"
        i += 3
        continue
      }
    }

    if (char === "{") {
      const repeat = repeatAt(chars, i)
      if (repeat) {
        const over = repeat.counts.find((count) => count > MAX_REPEAT)
        if (over !== undefined)
          return Result.fail(`the repeat count ${over} is more than the ${MAX_REPEAT} Go allows`)
        out += chars.slice(i, i + repeat.length).join("")
        i += repeat.length - 1
      } else {
        out += "\\{"
      }
      continue
    }
    if (char === "}") {
      out += "\\}"
      continue
    }

    out += char
  }

  return Result.succeed(out)
}

function escapeLiteral(text: string, inClass: boolean): string {
  return text.replace(inClass ? /[\^$\\.*+?()[\]{}|/-]/g : /[\^$\\.*+?()[\]{}|/]/g, "\\$&")
}

/**
 * The regex rule for `pattern`, in Go's syntax, its error `says` when a value
 * doesn't match it, or why it can't be one: a pattern over `MAX_PATTERN_CHARS`,
 * or one `compileGoRegex` refuses.
 */
export function goRegexRule(pattern: string, says?: string): Result.Result<RegexRule, string> {
  if (pattern.length > MAX_PATTERN_CHARS)
    return Result.fail(
      `it is ${pattern.length} characters long, more than the ${MAX_PATTERN_CHARS} a pattern may have`,
    )
  const regexp = compileGoRegex(pattern)
  if (Result.isFailure(regexp)) return Result.fail(regexp.failure)
  return Option.match(
    RegexRule.makeOption({
      kind: "regex",
      syntax: "go",
      pattern,
      regexp: regexp.success,
      ...(says === undefined ? {} : { message: says }),
    }),
    {
      onNone: () => Result.fail("its compiled form has a flag a Go pattern's doesn't"),
      onSome: Result.succeed,
    },
  )
}
