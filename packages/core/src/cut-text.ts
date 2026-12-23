export function cutText(text: string, max: number): string {
  const kept = text.slice(0, Math.max(0, max))
  const last = kept.charCodeAt(kept.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) {
    const next = text.charCodeAt(kept.length)
    if (next >= 0xdc00 && next <= 0xdfff) return kept.slice(0, -1)
  }
  return kept
}

export const withFullStop = (said: string): string => (/[.!?…]$/.test(said) ? said : `${said}.`)
