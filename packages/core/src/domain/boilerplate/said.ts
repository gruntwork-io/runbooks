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
