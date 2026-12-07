/**
 * The `env` prop of a <Command>, <Check> or <Finish> block: environment
 * variables its script runs with, by name.
 *
 *   <Command
 *     env={{ BUCKET: "{{ .inputs.BucketName }}", PR_TITLE: "{{ .outputs.fetch_pr.TITLE }}" }}
 *     command={`aws s3 mb "s3://$BUCKET"`}
 *   />
 *
 * Each value is a template, rendered with the same `.inputs` / `.outputs` as
 * the script, and reaches the script as data: the shell never parses it as
 * code, whatever it contains. The variables are the block's own. They don't
 * stay in the session for the blocks after it.
 *
 * It owns the quoting of a word for a shell too: `shellQuote` for a script
 * the app runs, and `shellWord`, `shellPath` and `unsafeShellWord` for a
 * command a person copies and pastes, which a block builds from its props.
 *
 * Imports only invisible.ts and cut-text.ts, which import nothing, so the
 * renderer can bundle it.
 */
import { cutText } from "../../cut-text.ts"
import {
  charactersIn,
  codePointName,
  LONE_SURROGATE,
  ONE_LINE_CHARACTER,
  startMarkedWithin,
} from "../../document/invisible.ts"

/** A block's env templates by variable name, as `parseBlockEnv` accepts them. */
export type BlockEnv = Readonly<Record<string, string>>

export type ParsedBlockEnv =
  | { readonly ok: true; readonly env: BlockEnv }
  | { readonly ok: false; readonly error: string }

// A name every shell can export: what POSIX allows for an env var name.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Whether Runbooks sets `name` itself for every run: RUNBOOK_OUTPUT, the log
 * files (RUNBOOK_LOG, RUNBOOK_INFO_LOG, ...), GENERATED_FILES and REPO_FILES.
 * The RUNBOOK_ prefix is kept for those.
 */
function isRunbookEnvVar(name: string): boolean {
  return name.startsWith("RUNBOOK_") || name === "GENERATED_FILES" || name === "REPO_FILES"
}

/**
 * Check a block's `env` prop. A block without one has an empty env. A number
 * or boolean value becomes its text, as a template would print it.
 */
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

/** Whether two blocks' envs set the same variables to the same templates. */
export function sameBlockEnv(a: BlockEnv, b: BlockEnv): boolean {
  const names = Object.keys(a)
  return names.length === Object.keys(b).length && names.every((name) => b[name] === a[name])
}

/**
 * `value` quoted for a POSIX shell: in single quotes, which leave everything
 * in them as it is, with each `'` in it written as `'\''`.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The characters no shell reads as anything but themselves, anywhere in a
 * word: ASCII letters and digits, and `_ @ % + = : , . / -`. Pinned
 * character by character, in every shell installed, by blockEnv.test.ts.
 */
const BARE = /^[A-Za-z0-9_@%+=:,./-]+$/

/**
 * `word` as one word of a command a person pastes into a POSIX shell, bash,
 * zsh, dash or ksh: as written when it holds only `BARE` characters and
 * doesn't start with `=`, which zsh expands to a command's path (`=ls`),
 * and single-quoted (`shellQuote`) otherwise. Check it with
 * `unsafeShellWord` first: quoting keeps a control character.
 */
export function shellWord(word: string): string {
  return BARE.test(word) && !word.startsWith("=") ? word : shellQuote(word)
}

/**
 * A path as `shellWord` gives it, but one that starts with `~/` keeps that
 * bare, so the shell expands it to the home folder, and quotes the rest:
 * `~/'Downloads/client (1).json'`. A program given the path doesn't expand
 * a `~`. A `~` that `/` doesn't follow, `~user/x` or `~1`, is quoted: a
 * shell reads it as another user's home or the folder stack, and aborts
 * the command when there is none.
 */
export function shellPath(path: string): string {
  if (!path.startsWith("~/")) return shellWord(path)
  const rest = path.slice(2)
  return `~/${rest === "" ? "" : shellWord(rest)}`
}

/**
 * The longest word a block puts in a command a person reads, then pastes:
 * a choice for a command that can still be read, not a shell's or a
 * kernel's limit, which are far above it. It is Linux's PATH_MAX, so any
 * path Linux opens fits, and far more than a list of scopes needs.
 */
export const MAX_SHELL_WORD = 4096

/** The joiner that makes one emoji of several, which `unsafeShellWord` refuses, and words as a joiner, where it is in no emoji sequence. */
const ZERO_WIDTH_JOINER = 0x200d

/** A line break, which only a word that is text, such as a pull request's body, may hold. */
const LINE_BREAK = /\n/g

/**
 * Why `word` can't go in a command a person copies, or undefined when it
 * can: a control character, as the window draws it raw, runs as a key
 * press when pasted (bash's and zsh's line editors take `\x01` and
 * `\x05` as cursor keys, and `\x1b[201~` ends a bracketed paste), and a
 * format or default-ignorable character is invisible in the window but
 * reaches the program (U+202E, U+200B): each character `markedOneLine`
 * marks (`ONE_LINE_CHARACTER`), so the tab, the carriage return and half of
 * a character, a lone surrogate, which no terminal takes, are refused, and
 * U+FE0F after a character that takes it, a heart or a keycap, is not: it
 * is drawn as it is, and nor are the U+200D and the tag characters in a
 * recommended emoji sequence, a flag or a family, which is drawn as one
 * emoji. A joiner between two pictographs that make no sequence, such as two
 * faces, is refused. A line break is refused too, unless `lines`: in
 * single quotes it is text in every shell, pasted or not, and a pull
 * request's body holds them; it is read as a space, so a joiner beside one
 * joins nothing. A word over `MAX_SHELL_WORD` characters is refused as one
 * nobody reads before pasting it; it would run. The caller leaves the
 * word's flag out of the command and says why, in the words this gives:
 * what the first character it refused is, half of a character, a joiner or
 * a control or invisible character.
 */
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

/** The same as `ONE_LINE_CHARACTER`, and a backtick: what a word in backticks names (`namedWord`'s `inCode`). */
const NAMED_CHARACTER_IN_CODE = new RegExp(`${ONE_LINE_CHARACTER.source}|\``, "u")

/** `text` with each character of `characters` it holds, outside the emoji sequences, written as `<U+XXXX>`. */
function withNames(text: string, characters: RegExp): string {
  let written = ""
  let from = 0
  for (const found of charactersIn(text, characters)) {
    written += `${text.slice(from, found.index)}<${codePointName(found.text.codePointAt(0) ?? 0)}>`
    from = found.index + found.text.length
  }
  return written + text.slice(from)
}

/**
 * `word` as a step that leaves it out names it: each character
 * `markedOneLine` marks (`ONE_LINE_CHARACTER`: an invisible one, a lone
 * surrogate, which no UTF-8 holds, a tab or a line break) written as
 * `<U+XXXX>`, so the reader sees where it is, and `U+FE0F` kept where an
 * emoji takes it and `U+200D` and tag characters where a recommended emoji
 * sequence holds them. In at most `max` characters of what it writes, a name
 * taking eight: when that doesn't fit, its longest start whose names fit
 * (`startMarkedWithin`), then `…`, which it also writes when the word was cut
 * first (`cutText`, which reads `max` characters, as a name is never shorter
 * than what it names). A start never ends in half a character, inside a
 * name, between a keycap's U+FE0F and its U+20E3 or after the U+200D or tag
 * character of an emoji sequence it cuts, which it would write as it is: a
 * start that ends inside a sequence names them. A caller that draws it as
 * markdown puts it in inline code; a configuration error's message is drawn
 * as text, so quotes do there. A word a message puts between backticks is
 * `inCode`: a backtick in it is named too, as it would end the span, and the
 * message is plain text, where doubling it escapes nothing.
 */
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

/** `export NAME='value'` lines that set `env` in a shell, one per variable. */
export function exportLines(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([name, value]) => `export ${name}=${shellQuote(value)}`)
    .join("\n")
}
