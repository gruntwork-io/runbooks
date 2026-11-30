/**
 * The boilerplate WASM's single-template render, in a worker thread
 * (`nodeWasmRuntime`). A render is a synchronous call into Go, which holds
 * its thread until it returns, so on the main thread nothing could stop it:
 * here, ending the thread stops it. The worker loads the WASM in the folder
 * its `workerData` names, says whether it could (`WorkerStarted`), and then
 * renders each request in turn.
 */
import { parentPort, workerData } from "node:worker_threads"
import { Schema } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"
import { loadWasm, type RenderReply, type WorkerStarted } from "./wasmLoad.ts"

const Folder = Schema.Struct({ folder: Schema.String, whenMissing: Schema.String })
const Request = Schema.Struct({
  template: Schema.String,
  varsJSON: Schema.String,
})

const port = parentPort
if (port === null) throw new Error("wasmWorker runs only as a worker thread.")
const say = (message: WorkerStarted | RenderReply) => port.postMessage(message)

loadWasm(Schema.decodeUnknownSync(Folder)(workerData)).then(
  (wasm) => {
    port.on("message", (message: unknown) => {
      const { template, varsJSON } = Schema.decodeUnknownSync(Request)(message)
      const out = wasm.boilerplateRenderTemplate(template, varsJSON)
      say(
        out instanceof Error
          ? { _tag: "Failed", message: out.message }
          : { _tag: "Rendered", text: out, memoryBytes: wasm.memoryBytes() },
      )
    })
    say({ _tag: "Loaded" })
  },
  // With nothing to listen for, the thread then ends.
  (error: unknown) => say({ _tag: "LoadFailed", message: errorMessage(error) }),
)
