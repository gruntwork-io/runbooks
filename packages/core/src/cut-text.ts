/**
 * Text a person reads, cut to a limit: by UTF-16 code units, as
 * `String.length` counts them, without leaving half a character.
 *
 * It imports nothing, so a block's definition can use it (a block.ts loads
 * no Node built-in), and so can a worker thread.
 */

/**
 * The start of `text` in at most `max` code units. It never ends in the
 * first half of a surrogate pair, as a character past U+FFFF (an emoji)
 * is written: a cut there leaves a lone surrogate, which shows as U+FFFD
 * and is no valid UTF-8. So it can be one unit short of `max`.
 */
export function cutText(text: string, max: number): string {
  const kept = text.slice(0, Math.max(0, max))
  const last = kept.charCodeAt(kept.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? kept.slice(0, -1) : kept
}
