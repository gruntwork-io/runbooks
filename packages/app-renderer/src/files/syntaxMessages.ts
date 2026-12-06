/**
 * What the window and its syntax worker (syntaxWorker.ts) say to each
 * other, and how the window reads what the worker said: a message crosses
 * threads as data, typed by nothing. Only types come from the worker's
 * modules, so the window's bundle holds no grammar.
 */
import type { Language, Token } from "./syntaxTokens.ts"

/** A card's text to colour, in its language: the colourer numbers each. */
export interface ColourRequest {
  readonly id: number
  readonly text: string
  readonly language: Language
}

/**
 * What the worker says: that it started, once, before it takes a request;
 * and for each request in turn, its tokens, or that Prism failed on it.
 */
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

/** `value` as a reply the worker sends, or undefined: the worker sends no such thing. */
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
