import { useEffect, useState } from "react"

export type CopyResult =
  | { readonly _tag: "Copied" }
  | { readonly _tag: "NotCopied"; readonly reason: string }

const COPIED_FOR_MS = 2_000

export const COPY_TOOLTIP_FEEDBACK = { copiedForMs: 1500, notCopiedForMs: 6000 } as const

export async function copyToClipboard(text: string): Promise<CopyResult> {
  try {
    await navigator.clipboard.writeText(text)
    return { _tag: "Copied" }
  } catch (error) {
    return { _tag: "NotCopied", reason: error instanceof Error ? error.message : String(error) }
  }
}

export interface CopyFeedback {
  readonly result: CopyResult | undefined
  readonly copy: (text: string) => Promise<CopyResult>
  readonly notCopied: (reason: string) => void
}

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
