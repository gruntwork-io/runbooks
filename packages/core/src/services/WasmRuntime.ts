import { Context, Effect } from "effect"
import type { WasmError } from "../errors/index.ts"

export interface RenderBounds {
  readonly timeLimitMillis: number
  readonly maxChars: number
}

export interface RenderedText {
  readonly text: string
  readonly length: number
  readonly millis?: number
}

export interface WasmRuntimeShape {
  /** The WASM hard-codes OnMissingKey=ExitWithError: a missing key fails with kind `internal`. */
  readonly renderTemplate: (
    templateStr: string,
    varsJSON: string,
  ) => Effect.Effect<string, WasmError>

  readonly renderPreview: (
    templateStr: string,
    varsJSON: string,
    bounds: RenderBounds,
  ) => Effect.Effect<RenderedText, WasmError>
}

export class WasmRuntime extends Context.Service<WasmRuntime, WasmRuntimeShape>()("WasmRuntime") {}
