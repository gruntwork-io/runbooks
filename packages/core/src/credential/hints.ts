/**
 * The values a credential block's instruction names for a person to sign
 * in by hand with, such as a project, a tenant or an SSO start URL, which
 * they copy into a terminal or a sign-in prompt. One that can't be pasted
 * (`unsafeShellWord`: a control or invisible character, a line break, or
 * over `MAX_SHELL_WORD` characters) is left out, as a command leaves it
 * out, and the hint says why.
 */
import { inlineCode } from "@runbooks/blocks-core/contract"
import { unsafeShellWord } from "../domain/exec/blockEnv.ts"

/** `value` as inline code, or undefined when it is not given or can't be pasted. */
export const pastedCode = (value: string | undefined): string | undefined =>
  value === undefined || value === "" || unsafeShellWord(value) !== undefined
    ? undefined
    : inlineCode(value)

/**
 * The hints list's lines, one for each value given: `- Label: `value``, or
 * `- Label: left out, as it can't be pasted: <why>.` for one that can't be.
 */
export const hintLines = (
  hints: ReadonlyArray<readonly [label: string, value: string | undefined]>,
): ReadonlyArray<string> =>
  hints.flatMap(([label, value]) => {
    if (value === undefined || value === "") return []
    const why = unsafeShellWord(value)
    return [
      why === undefined
        ? `- ${label}: ${inlineCode(value)}`
        : `- ${label}: left out, as it can't be pasted: ${why}.`,
    ]
  })
