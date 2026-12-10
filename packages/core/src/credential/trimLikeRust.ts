const WHITE_SPACE = /\p{White_Space}/u

/**
 * A value a plugin trims is trimmed with this, never String.trim:
 * Rust's trim removes U+0085 and keeps U+FEFF, the reverse of JavaScript's.
 */
export const trimLikeRust = (text: string): string => {
  let start = 0
  let end = text.length
  while (start < end && WHITE_SPACE.test(text.charAt(start))) start += 1
  while (end > start && WHITE_SPACE.test(text.charAt(end - 1))) end -= 1
  return text.slice(start, end)
}
