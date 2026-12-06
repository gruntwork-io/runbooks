const WHITE_SPACE = /\p{White_Space}/u

/**
 * `text` without the characters at its ends that Rust's `str::trim` removes,
 * as a plugin trims a value: those with the Unicode White_Space property,
 * which holds U+0085 and not U+FEFF. JavaScript's `trim` does the reverse.
 * The fakes and the blocks that send a plugin a value it trims use it, so a
 * value the plugin would refuse is not made one it takes.
 */
export const trimLikeRust = (text: string): string => {
  let start = 0
  let end = text.length
  while (start < end && WHITE_SPACE.test(text.charAt(start))) start += 1
  while (end > start && WHITE_SPACE.test(text.charAt(end - 1))) end -= 1
  return text.slice(start, end)
}
