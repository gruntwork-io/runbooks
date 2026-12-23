import { Brand, Schema } from "effect"

export const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]*_$/

export const EnvPrefix = Schema.String.check(
  Schema.isPattern(ENV_PREFIX_PATTERN, {
    message:
      "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as PROD_",
  }),
).pipe(Schema.brand("EnvPrefix"))
export type EnvPrefix = typeof EnvPrefix.Type

const WHITE_SPACE = /\p{White_Space}/u

/** A value a plugin trims is trimmed with this, never String.trim: Rust's trim removes U+0085 and keeps U+FEFF, the reverse of JavaScript's. */
export const trimLikeRust = (text: string): string => {
  let start = 0
  let end = text.length
  while (start < end && WHITE_SPACE.test(text.charAt(start))) start += 1
  while (end > start && WHITE_SPACE.test(text.charAt(end - 1))) end -= 1
  return text.slice(start, end)
}

export type GivenText = string & Brand.Brand<"GivenText">

const asGiven = Brand.nominal<GivenText>()

type Trim = (text: string) => string

export const given = (
  text: string | undefined,
  trim: Trim = trimLikeRust,
): GivenText | undefined => {
  const trimmed = text === undefined ? "" : trim(text)
  return trimmed === "" ? undefined : asGiven(trimmed)
}

export const givenOf = (
  texts: { readonly [name: string]: string | undefined },
  trim: Trim = trimLikeRust,
): { readonly [name: string]: GivenText } =>
  Object.fromEntries(
    Object.entries(texts).flatMap(([name, text]) => {
      const kept = given(text, trim)
      return kept === undefined ? [] : [[name, kept] as const]
    }),
  )
