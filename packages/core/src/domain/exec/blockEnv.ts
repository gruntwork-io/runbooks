import { cutText } from "../../cut-text.ts"
import {
  charactersIn,
  codePointName,
  LONE_SURROGATE,
  ONE_LINE_CHARACTER,
  startMarkedWithin,
} from "../../document/invisible.ts"

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

const BARE = /^[A-Za-z0-9_@%+=:,./-]+$/

/** Check a word with unsafeShellWord first: quoting keeps a control character. */
export function shellWord(word: string): string {
  return BARE.test(word) && !word.startsWith("=") ? word : shellQuote(word)
}

export function shellPath(path: string): string {
  if (!path.startsWith("~/")) return shellWord(path)
  const rest = path.slice(2)
  return `~/${rest === "" ? "" : shellWord(rest)}`
}

export type ShellPlatform = "darwin" | "linux" | "win32"

export type ShellPathForm =
  | { readonly _tag: "Word"; readonly word: string }
  | { readonly _tag: "Unsafe"; readonly reason: string }

const WINDOWS_BARE = /^[A-Za-z0-9_+:./\\-]+$/
const WINDOWS_QUOTABLE = /^[A-Za-z0-9_+:./\\ -]+$/

/** On Windows a path is a word only if it holds nothing but letters, digits, `_ + : . / \ -` and spaces: Command Prompt and PowerShell expand `$`, `%`, `!` and a backtick inside double quotes. */
export function shellPathFor(platform: ShellPlatform, path: string): ShellPathForm {
  const reason = unsafeShellWord(path)
  if (reason !== undefined) return { _tag: "Unsafe", reason }
  const word = path.startsWith("-") ? `./${path}` : path
  if (platform !== "win32") return { _tag: "Word", word: shellWord(word) }
  if (WINDOWS_BARE.test(word)) return { _tag: "Word", word }
  if (!WINDOWS_QUOTABLE.test(word))
    return {
      _tag: "Unsafe",
      reason:
        "it holds a character other than letters, digits, spaces and _ + : . / \\ -, which Command Prompt or PowerShell may read inside double quotes",
    }
  if (word.endsWith("\\"))
    return {
      _tag: "Unsafe",
      reason: "it ends with a backslash, which a program reads as escaping the closing quote",
    }
  return { _tag: "Word", word: `"${word}"` }
}

export const MAX_SHELL_WORD = 4096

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
