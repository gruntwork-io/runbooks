/** Import only types from the worker's modules, or the window's bundle takes Prism's grammars. */
import type { Language, Token } from "./syntaxTokens.ts"

export interface ColourRequest {
  readonly id: number
  readonly text: string
  readonly language: Language
}

export type ColourReply =
  | { readonly _tag: "Started" }
  | { readonly _tag: "Coloured"; readonly id: number; readonly tokens: ReadonlyArray<Token> }
  | { readonly _tag: "Failed"; readonly id: number }

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null

const isToken = (value: unknown): value is Token =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === "string" &&
  typeof value[1] === "string"

export function replyOf(value: unknown): ColourReply | undefined {
  if (!isRecord(value)) return undefined
  if (value._tag === "Started") return { _tag: "Started" }
  if (typeof value.id !== "number") return undefined
  if (value._tag === "Failed") return { _tag: "Failed", id: value.id }
  const { tokens } = value
  return value._tag === "Coloured" && Array.isArray(tokens) && tokens.every(isToken)
    ? { _tag: "Coloured", id: value.id, tokens }
    : undefined
}
