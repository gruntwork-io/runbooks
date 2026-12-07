/**
 * The window's one way to the clipboard, and the feedback each copy button
 * gives, as today's `useCopyToClipboard` (web/src/hooks/useCopyToClipboard.ts):
 * a copy says it copied for a moment, then the button is as it was. Where
 * today's says nothing when the clipboard refuses, this says why, for the
 * button to show.
 *
 * It writes through the page's `navigator`. In the tests' page that is
 * Bun's, which a test gives a clipboard of its own, as user-event replaces
 * the jsdom window's with one it keeps.
 */
import { useEffect, useState } from "react"

/** What a copy came to: copied, or not, and why not. */
export type CopyResult =
  | { readonly _tag: "Copied" }
  /** `reason`: the clipboard's, or the caller's when it had nothing to copy (`notCopied`). */
  | { readonly _tag: "NotCopied"; readonly reason: string }

/** How long a copy says it copied, unless the button says otherwise: as today's copy buttons mostly do. */
const COPIED_FOR_MS = 2_000

/**
 * How long a copy button whose tooltip says what its click came to says it:
 * as long as today's says it copied, and long enough to read a sentence that
 * says why it did not. The sessions' buttons and View Plan's use it.
 */
export const COPY_TOOLTIP_FEEDBACK = { copiedForMs: 1500, notCopiedForMs: 6000 } as const

/** Writes `text` to the clipboard, and says whether it took it: it never rejects. */
export async function copyToClipboard(text: string): Promise<CopyResult> {
  try {
    await navigator.clipboard.writeText(text)
    return { _tag: "Copied" }
  } catch (error) {
    return { _tag: "NotCopied", reason: error instanceof Error ? error.message : String(error) }
  }
}

export interface CopyFeedback {
  /** What the last copy came to, while the button says it: absent before the first, and once it lapses. */
  readonly result: CopyResult | undefined
  /** Copies `text`. Another copy while the last is said says the new one, for as long again. */
  readonly copy: (text: string) => Promise<CopyResult>
  /** Says nothing was copied, for `reason`: the caller had no text to copy. */
  readonly notCopied: (reason: string) => void
}

/**
 * A copy button's feedback: `copiedForMs` says how long Copied lasts,
 * `notCopiedForMs` how long NotCopied does (absent: until the next copy).
 * The timer goes when the button does.
 */
export function useCopyToClipboard({
  copiedForMs = COPIED_FOR_MS,
  notCopiedForMs,
}: { readonly copiedForMs?: number; readonly notCopiedForMs?: number } = {}): CopyFeedback {
  const [result, setResult] = useState<CopyResult | undefined>(undefined)
  useEffect(() => {
    if (result === undefined) return
    const lasts = result._tag === "Copied" ? copiedForMs : notCopiedForMs
    if (lasts === undefined) return
    const timer = setTimeout(() => setResult(undefined), lasts)
    return () => clearTimeout(timer)
  }, [result, copiedForMs, notCopiedForMs])
  return {
    result,
    copy: async (text) => {
      const copied = await copyToClipboard(text)
      setResult(copied)
      return copied
    },
    notCopied: (reason) => setResult({ _tag: "NotCopied", reason }),
  }
}
