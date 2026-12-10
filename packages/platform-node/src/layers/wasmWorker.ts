import { parentPort, workerData } from "node:worker_threads"
import { Schema } from "effect"
import { cutText } from "@runbooks/core/cut-text"
import { bugInRunbooksError } from "@runbooks/core/errors/bug"
import { errorMessage } from "@runbooks/core/errors/message"
import { loadWasm, RenderRequest, type RenderReply, type WorkerStarted } from "./wasmLoad.ts"

const Folder = Schema.Struct({
  folder: Schema.String,
  whenMissing: Schema.String,
  maxMemoryBytes: Schema.Number,
})

const STOPPED =
  "The boilerplate WASM stopped while it rendered the template, as Go does when it runs out of memory, and gave no text."

const port = parentPort
if (port === null) throw bugInRunbooksError("wasmWorker ran outside a worker thread")
const say = (message: WorkerStarted | RenderReply) => port.postMessage(message)

const { maxMemoryBytes, ...wasmFolder } = Schema.decodeUnknownSync(Folder)(workerData)
loadWasm(wasmFolder, maxMemoryBytes).then(
  (wasm) => {
    port.on("message", (message: unknown) => {
      const { template, varsJSON, maxChars } = Schema.decodeUnknownSync(RenderRequest)(message)
      const out = wasm.boilerplateRenderTemplate(template, varsJSON)
      if (typeof out === "string") {
        const text = maxChars === undefined ? out : cutText(out, maxChars)
        say({ _tag: "Rendered", text, length: out.length, memoryBytes: wasm.memoryBytes() })
      } else if (out instanceof Error) {
        say({ _tag: "Failed", message: out.message })
      } else {
        say({ _tag: "Stopped", message: STOPPED })
        process.exit(1)
      }
    })
    say({ _tag: "Loaded" })
  },
  (error: unknown) => say({ _tag: "LoadFailed", message: errorMessage(error) }),
)
