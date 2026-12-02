/**
 * A forge call's failure as the person reads it, wherever one is shown:
 * GitAuth's sign-in and the pull request block's request. `quoted` is the
 * error's own words, fit to show; `certificateFailureText` says what a
 * certificate failure means and how to fix it.
 */
import { cutText } from "../../cut-text.ts"
import { INVISIBLE_CHARACTER } from "../../document/invisible.ts"
import type { ForgeApiError } from "../../services/ForgeClient.ts"
import { redactSecrets } from "./redact.ts"

/** The most of an error's own words a message quotes: a host's answer can be a whole page. */
const MAX_QUOTED = 200

/**
 * Whether `char` is a control character a terminal acts on: C0 (ESC
 * starts an escape sequence, and BEL ends OSC 52, which sets the
 * clipboard), DEL, or C1 (0x9b is an 8-bit CSI). By character code: a
 * regex that matches them trips no-control-regex.
 */
const isControl = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return code < 0x20 || (code >= 0x7f && code <= 0x9f)
}

/**
 * Whether `char` is invisible (`INVISIBLE_CHARACTER`: a zero-width space, a
 * bidi override that reorders a line, the combining grapheme joiner
 * U+034F, the Hangul filler U+3164), or U+FE0F, which the rule passes for
 * an emoji's sake. A secret check compares words with every one of them
 * gone (`bare`), U+FE0F too: a host may put one inside a token it echoes.
 */
const isFormat = (char: string): boolean => INVISIBLE_CHARACTER.test(char) || char === "️"

/**
 * Whether `char` shows as a blank: whitespace, or U+2800, the blank Braille
 * pattern, which is neither whitespace nor default-ignorable.
 */
const isBlank = (char: string): boolean => /[\s⠀]/u.test(char)

/** `text` with each blank a space, and every control or format character gone. */
const withoutControls = (text: string): string =>
  Array.from(text, (char) =>
    isBlank(char) ? " " : isControl(char) || isFormat(char) ? "" : char,
  ).join("")

/** `text` with no blank, control or format character: what a secret check compares. */
const bare = (text: string): string =>
  Array.from(text)
    .filter((char) => !isBlank(char) && !isControl(char) && !isFormat(char))
    .join("")

/**
 * An error's own words, fit to show the person. A client's error carries
 * the host's answer as it came, and `runbooks test` prints it to a
 * terminal, so its control and format characters go (`withoutControls`).
 * A host can echo the token it was sent (fetch, too, quotes a header it
 * refuses), so words that hold `secret` are not shown at all, both
 * compared `bare`: a blank, control or format character the host put
 * inside the token, or one the token held, hides nothing.
 * Other tokens' shapes are redacted, and the rest is put on one line and
 * cut to MAX_QUOTED, after the whole was scanned.
 */
export const quoted = (message: string, secret: string | undefined): string => {
  const shown = withoutControls(message)
  const hidden = secret === undefined ? "" : bare(secret)
  if (hidden !== "" && bare(message).includes(hidden))
    return "(what it said held a secret the app sent it, so the app does not show it)"
  const line = redactSecrets(shown).replace(/\s+/g, " ").trim()
  return line.length > MAX_QUOTED ? `${cutText(line, MAX_QUOTED)}…` : line
}

/**
 * The Custom CA Certificate… item, where the app's menus put it on each
 * platform (customCaMenu, packages/app-main/src/system/customCaChoice.ts,
 * whose test holds the two to each other).
 */
export const CUSTOM_CA_ITEM =
  "Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux"

/**
 * What a forge call that failed on the host's certificate means, and how
 * to fix it, for `classifyTlsError`'s two certificate kinds: "tls", a chain
 * no authority Runbooks trusts signed, which adding the authority fixes;
 * and "server-cert", a certificate that is itself wrong, which no added
 * authority fixes. `at` names the host, as "GitLab at gitlab.example.com",
 * and `retry` is the step that tries again once it is fixed, such as "run
 * this block again". The error's own words follow, `quoted` with `secret`,
 * what the call sent. Undefined for any other failure.
 */
export const certificateFailureText = (
  error: ForgeApiError,
  at: string,
  retry: string,
  secret?: string,
): string | undefined => {
  switch (error.kind) {
    case "tls":
      return `${at}: its certificate isn't signed by an authority Runbooks trusts. Add your organization's CA certificate with ${CUSTOM_CA_ITEM}, then ${retry}. Error: ${quoted(error.message, secret)}`
    case "server-cert":
      return `${at}: its certificate is invalid: it has expired, isn't valid yet, was revoked or was issued for another host. Adding a CA certificate won't fix it: ask the host's administrator to fix its certificate, then ${retry}. Error: ${quoted(error.message, secret)}`
    case "network":
    case undefined:
      return undefined
  }
}
