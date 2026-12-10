/** Imports only invisible.ts and cut-text.ts, which load nothing else: the renderer bundles it. */
import { cutText } from "../../cut-text.ts"
import {
  charactersIn,
  codePointName,
  LONE_SURROGATE,
  ONE_LINE_CHARACTER,
  startMarkedWithin,
} from "../../document/invisible.ts"

export type BlockEnv = Readonly<Record<string, string>>

export type ParsedBlockEnv =
  | { readonly ok: true; readonly env: BlockEnv }
  | { readonly ok: false; readonly error: string }

// A POSIX env var name: a copy of the identifier regex in document/envName.ts and elsewhere.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The names Runbooks sets for every run: a copy of isReservedEnvName in document/envName.ts. */
function isRunbookEnvVar(name: string): boolean {
  return name.startsWith("RUNBOOK_") || name === "GENERATED_FILES" || name === "REPO_FILES"
}

export function parseBlockEnv(value: unknown): ParsedBlockEnv {
  if (value === undefined) return { ok: true, env: {} }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      ok: false,
      error:
        "The env prop must be an object of variable names and values, such as " +
        'env={{ BUCKET: "{{ .inputs.BucketName }}" }}.',
    }
  }

  const entries: Array<[string, string]> = []
  for (const [name, item] of Object.entries(value)) {
    if (!ENV_NAME.test(name)) {
      return {
        ok: false,
        error: `"${name}" in env is not a variable name. Use letters, digits and underscores, and don't start with a digit.`,
      }
    }
    if (isRunbookEnvVar(name)) {
      return {
        ok: false,
        error: `${name} in env is a variable Runbooks sets for every script. Pick another name.`,
      }
    }
    if (typeof item === "string") {
      entries.push([name, item])
    } else if (typeof item === "number" || typeof item === "boolean") {
      entries.push([name, String(item)])
    } else {
      return {
        ok: false,
        error: `${name} in env must be a string, number or boolean.`,
      }
    }
  }
  return { ok: true, env: Object.fromEntries(entries) }
}

export function sameBlockEnv(a: BlockEnv, b: BlockEnv): boolean {
  const names = Object.keys(a)
  return names.length === Object.keys(b).length && names.every((name) => b[name] === a[name])
}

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
