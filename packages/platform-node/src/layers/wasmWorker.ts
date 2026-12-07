/**
 * The boilerplate WASM's single-template render, in a worker thread
 * (`nodeWasmRuntime`). A render is a synchronous call into Go, which holds
 * its thread until it returns, so on the main thread nothing could stop it:
 * here, ending the thread stops it. The worker loads the WASM in the folder
 * its `workerData` names, says whether it could (`WorkerStarted`), and then
 * renders each request in turn, until a render stops Go's program.
 */
import { parentPort, workerData } from "node:worker_threads"
import { Schema } from "effect"
import { cutText } from "@runbooks/core/cut-text"
import { bugInRunbooksError } from "@runbooks/core/errors/bug"
import { errorMessage } from "@runbooks/core/errors/message"
import { loadWasm, RenderRequest, type RenderReply, type WorkerStarted } from "./wasmLoad.ts"

const Folder = Schema.Struct({
  folder: Schema.String,
  whenMissing: Schema.String,
  /** The most the WASM's memory may grow to (`withMemoryCap`). */
  maxMemoryBytes: Schema.Number,
})

/** What a render's call gives when Go's program stopped during it: no text, and none after. */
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
        // Only what the main thread keeps crosses to it: a preview keeps `maxChars`.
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
  // With nothing to listen for, the thread then ends.
  (error: unknown) => say({ _tag: "LoadFailed", message: errorMessage(error) }),
)
