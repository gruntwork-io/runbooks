/**
 * The syntax worker: a thread of the window's that finds a Files card's
 * tokens (syntaxTokens.ts) for the colourer (colourer.ts), so that the
 * window's own thread only draws them. It says it started, then answers
 * each request in turn. Prism can't stop partway through a text, so past
 * a card's time the colourer ends this thread, and starts another.
 */
import { type ColourReply, type ColourRequest, isRecord } from "./syntaxMessages.ts"
import { isLanguage, tokensOf } from "./syntaxTokens.ts"

const isColourRequest = (value: unknown): value is ColourRequest =>
  isRecord(value) &&
  typeof value.id === "number" &&
  typeof value.text === "string" &&
  isLanguage(value.language)

const say = (reply: ColourReply) => postMessage(reply)

addEventListener("message", (event: MessageEvent<unknown>) => {
  const request = event.data
  // The colourer sends nothing else; anything else waits out its time.
  if (!isColourRequest(request)) return
  try {
    say({ _tag: "Coloured", id: request.id, tokens: tokensOf(request.text, request.language) })
  } catch {
    say({ _tag: "Failed", id: request.id })
  }
})
say({ _tag: "Started" })
