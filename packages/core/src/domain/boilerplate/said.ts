/**
 * How a message about a runbook or a boilerplate config quotes what its
 * author wrote: a block's id, a reference, a variable's or a section's
 * name, a type, a condition's value.
 */
import { namedWord } from "../exec/blockEnv.ts"

/** The most characters of what a config wrote that a message quotes. */
export const SAID_CHARS = 60

/**
 * `text` from a config, as a message quotes it: its first `SAID_CHARS`
 * characters, then `…` if there is more, and each control, format or
 * invisible character as `<U+XXXX>` (`namedWord`). So a long one can't
 * fill the message, and an escape or a bidi override can't reach the
 * terminal `runbooks validate` prints to.
 */
export const said = (text: string): string => namedWord(text, SAID_CHARS)

/**
 * `text` from a config as a message quotes it between backticks: as `said`
 * quotes a name, and each backtick in it as `<U+0060>`, so it can't end the
 * span early and read as two names. The message is plain text, where
 * doubling a backtick escapes nothing.
 */
export const saidInCode = (text: string): string => namedWord(text, SAID_CHARS, { inCode: true })

/** The most characters of a path a message quotes: a path on macOS holds at most 1,024 (PATH_MAX). */
export const SAID_PATH_CHARS = 1_024

/**
 * A path a runbook names, or a file in a folder it names, as a message
 * quotes it: as `said` quotes a name, but cut at `SAID_PATH_CHARS`, so a
 * folder nested deep is quoted whole and a 200,000-character prop isn't.
 */
export const saidPath = (path: string): string => namedWord(path, SAID_PATH_CHARS)

/**
 * A block's tag and id, as a warning's or an error's location holds them:
 * each as a message quotes a name (`said`), so a block with a long id does
 * not carry it whole in every warning and error it has.
 */
export const saidBlock = (block: {
  readonly tag: string
  readonly id?: string
}): { readonly tag: string; readonly id?: string } => ({
  tag: said(block.tag),
  ...(block.id === undefined ? {} : { id: said(block.id) }),
})
