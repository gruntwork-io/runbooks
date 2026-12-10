import { parentPort, workerData } from "node:worker_threads"
import { Option, Result, Schema } from "effect"
import { previewTree } from "@runbooks/core/document/markdown"
import { bugInRunbooksError } from "@runbooks/core/errors/bug"
import { type PreviewReply, PreviewRequest } from "./previewParserMessages.ts"

const port = parentPort
if (port === null) throw bugInRunbooksError("previewParserWorker ran outside a worker thread")
const say = (reply: PreviewReply) => port.postMessage(reply)

// A decode's failure quotes what it was given, the text among it: none of it crosses.
const request = Schema.decodeUnknownOption(PreviewRequest)(workerData)
if (Option.isNone(request)) throw bugInRunbooksError("previewParserWorker was given no preview")
const { text, mostTreeChars } = request.value
say({ _tag: "Reading" })
let previewed: ReturnType<typeof previewTree>
try {
  previewed = previewTree(text, mostTreeChars)
} catch (error) {
  // Its message may quote the text, which may hold a secret: only its name crosses.
  throw bugInRunbooksError(
    `reading a preview's text threw ${error instanceof Error ? error.name : typeof error}`,
  )
}
say(
  Result.isSuccess(previewed)
    ? { _tag: "Previewed", tree: JSON.stringify(previewed.success) }
    : { _tag: "Refused", ...previewed.failure },
)
// A message listener holds the thread open until the engine ends it.
port.on("message", () => {})
