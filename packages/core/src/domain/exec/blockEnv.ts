import type { Brand } from "effect"
import { cutText } from "../../cut-text.ts"
import {
  charactersIn,
  codePointName,
  LONE_SURROGATE,
  ONE_LINE_CHARACTER,
  startMarkedWithin,
} from "../../document/invisible.ts"
import { PATH_MAX } from "../../relative-path.ts"

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

const BARE = /^[A-Za-z0-9_@%+=:,./-]+$/

const quotedWord = (word: string): string =>
  BARE.test(word) && !word.startsWith("=") ? word : shellQuote(word)

/** A word unsafeShellWord finds nothing wrong with: quoting keeps a control character. */
export type SafeShellWord = string & Brand.Brand<"SafeShellWord">

export const isSafeShellWord = (
  word: string,
  options?: { readonly lines?: boolean },
): word is SafeShellWord => unsafeShellWord(word, options) === undefined

export function shellWord(word: SafeShellWord): string {
  return quotedWord(word)
}

export function shellPath(path: SafeShellWord): string {
  if (!path.startsWith("~/")) return quotedWord(path)
  const rest = path.slice(2)
  return `~/${rest === "" ? "" : quotedWord(rest)}`
}

export type ShellPlatform = "darwin" | "linux" | "win32"

export type ShellPathForm =
  | { readonly _tag: "Word"; readonly word: string }
  | { readonly _tag: "Unsafe"; readonly reason: string }

const WINDOWS_BARE = /^[A-Za-z0-9_+:./\\-]+$/
const POWERSHELL_EXPANDED = /[$`]/
const CMD_EXPANDED = /[%!]/
const POWERSHELL_WILDCARD = /[*?[\]]/
const CURLY_DOUBLE_QUOTES = new RegExp(`[${String.fromCodePoint(0x201c, 0x201d, 0x201e)}]`)

function unsafeInWindowsQuotes(word: string): string | undefined {
  if (POWERSHELL_EXPANDED.test(word))
    return "it holds a $ or a backtick, which PowerShell expands inside double quotes"
  if (CMD_EXPANDED.test(word))
    return "it holds a % or !, which Command Prompt expands inside double quotes (%VAR%, and !VAR! under delayed expansion)"
  if (POWERSHELL_WILDCARD.test(word))
    return "it holds a *, ?, [ or ], which PowerShell reads as a wildcard in a path, even inside double quotes"
  if (word.includes('"') || CURLY_DOUBLE_QUOTES.test(word))
    return "it holds a double quote or a curly double quote, which ends the quoted word in Command Prompt or PowerShell"
  if (word.endsWith("\\"))
    return "it needs double quotes and ends with a backslash, which a program reads as escaping the closing quote"
  return undefined
}

/** On Windows a path of only letters, digits and `_ + : . / \ -` is a bare word; any other is in double quotes unless it holds `$`, a backtick, `%`, `!`, `*`, `?`, `[`, `]`, `"` or a curly double quote, or ends in `\`. */
export function shellPathFor(platform: ShellPlatform, path: string): ShellPathForm {
  const reason = unsafeShellWord(path)
  if (reason !== undefined) return { _tag: "Unsafe", reason }
  const word = path.startsWith("-") ? `./${path}` : path
  if (platform !== "win32") return { _tag: "Word", word: quotedWord(word) }
  if (WINDOWS_BARE.test(word)) return { _tag: "Word", word }
  const unsafe = unsafeInWindowsQuotes(word)
  return unsafe === undefined
    ? { _tag: "Word", word: `"${word}"` }
    : { _tag: "Unsafe", reason: unsafe }
}

export const MAX_SHELL_WORD = PATH_MAX

const ZERO_WIDTH_JOINER = 0x200d

const LINE_BREAK = /\n/g

export function unsafeShellWord(
  word: string,
  { lines = false }: { readonly lines?: boolean } = {},
): string | undefined {
  if (word.length > MAX_SHELL_WORD)
    return `it is ${word.length} characters long, over the ${MAX_SHELL_WORD} a command copied by hand takes`
  const kept = lines ? word.replace(LINE_BREAK, " ") : word
  const found = charactersIn(kept, ONE_LINE_CHARACTER).next()
  if (found.done) return undefined
  const at = found.value.text.codePointAt(0) ?? 0
  const named = codePointName(at)
  if (LONE_SURROGATE.test(found.value.text))
    return `it holds ${named}, half of a character, which a terminal can't take`
  if (at === ZERO_WIDTH_JOINER)
    return `it holds ${named}, a joiner, which the window marks instead of drawing the characters it joins as one`
  return `it holds ${named}, a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show`
}

const NAMED_CHARACTER_IN_CODE = new RegExp(`${ONE_LINE_CHARACTER.source}|\``, "u")

function withNames(text: string, characters: RegExp): string {
  let written = ""
  let from = 0
  for (const found of charactersIn(text, characters)) {
    written += `${text.slice(from, found.index)}<${codePointName(found.text.codePointAt(0) ?? 0)}>`
    from = found.index + found.text.length
  }
  return written + text.slice(from)
}

export function namedWord(
  word: string,
  max: number,
  { inCode = false }: { readonly inCode?: boolean } = {},
): string {
  const characters = inCode ? NAMED_CHARACTER_IN_CODE : ONE_LINE_CHARACTER
  const name = (text: string) => withNames(text, characters)
  const read = cutText(word, max)
  const whole = name(read)
  if (read.length === word.length && whole.length <= max) return whole
  return `${name(startMarkedWithin(read, max, name))}…`
}

export function exportLines(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([name, value]) => `export ${name}=${shellQuote(value)}`)
    .join("\n")
}
