import { once } from "node:events"
import { writeSync } from "node:fs"
import { Effect, ManagedRuntime } from "effect"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import { nodeWasmRuntime } from "../layers/NodeWasmRuntime.ts"

const [worker, folder, template, millis] = process.argv.slice(2)
let firstThreadEnded: Promise<unknown> | undefined
process.once("worker", (thread) => {
  firstThreadEnded = once(thread, "exit")
})
const runtime = ManagedRuntime.make(
  nodeWasmRuntime({ folder: folder!, worker: worker!, whenMissing: "" }),
)
const render = (source: string) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const wasm = yield* WasmRuntime
      const bounds = { timeLimitMillis: Number(millis), maxChars: 100 }
      return yield* wasm.renderPreview(source, "{}", bounds).pipe(
        Effect.match({
          onSuccess: ({ text }) => ({ text }),
          onFailure: ({ kind, message }) => ({ kind, message }),
        }),
      )
    }),
  )
const first = await render(template!)
const say = (value: object) => writeSync(1, `${JSON.stringify(value)}\n`)
say(first)
if (firstThreadEnded === undefined) throw new Error("No thread was seen in the first render.")
// A thread that never ends leaves this unsettled, and Node then exits with code 13.
await firstThreadEnded
say(await render('still {{ "renders" }}'))
