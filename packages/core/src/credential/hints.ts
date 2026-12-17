import { inlineCode } from "@runbooks/blocks-core/contract"
import { unsafeShellWord } from "../domain/exec/blockEnv.ts"

export const pastedCode = (value: string | undefined): string | undefined =>
  value === undefined || value === "" || unsafeShellWord(value) !== undefined
    ? undefined
    : inlineCode(value)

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
