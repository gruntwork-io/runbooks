import { isReadonlyObject } from "effect/Predicate"
import type { ColourReply, ColourRequest } from "./syntaxMessages.ts"
import { isLanguage, tokensOf } from "./syntaxTokens.ts"

const isColourRequest = (value: unknown): value is ColourRequest =>
  isReadonlyObject(value) &&
  typeof value.id === "number" &&
  typeof value.text === "string" &&
  isLanguage(value.language)

const say = (reply: ColourReply) => postMessage(reply)

addEventListener("message", (event: MessageEvent<unknown>) => {
  const request = event.data
  if (!isColourRequest(request)) return
  try {
    say({ _tag: "Coloured", id: request.id, tokens: tokensOf(request.text, request.language) })
  } catch {
    say({ _tag: "Failed", id: request.id })
  }
})
say({ _tag: "Started" })
