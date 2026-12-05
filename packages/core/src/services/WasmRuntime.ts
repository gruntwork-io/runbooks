/**
 * In-process Go-WASM runtime that hosts the boilerplate WASM's single
 * template render (boilerplateRenderTemplate). Loading the WASM is expensive
 * (~600-900ms for the full build on M-series); this service exists to keep
 * one warm Go runtime alive for the lifetime of the main process so every
 * render after the first is a cheap JS→Go call.
 */
import { Context, Effect } from "effect"
import type { WasmError } from "../errors/index.ts"

/** How far a preview's render may go: its time, and the text it gives back. */
export interface RenderBounds {
  /**
   * Past this, the render is stopped and fails as one that took too long.
   * The clock starts once the render has the runtime to itself: its wait
   * for another's render, or for the runtime to start, is not counted.
   */
  readonly timeLimitMillis: number
  /** The most of the text the render gives back, in UTF-16 code units, as `String.length` counts. */
  readonly maxChars: number
}

/** A bounded render's text: at most `RenderBounds.maxChars` of it, and the whole text's `length`. */
export interface RenderedText {
  readonly text: string
  readonly length: number
  /** How long it had the runtime to itself, in milliseconds, where the runtime times it. */
  readonly millis?: number
}

/**
 * Service surface. Methods accept already-JSON-encoded strings rather than
 * parsed objects because the WASM bridge does the parsing internally — we
 * would just be re-serializing.
 */
export interface WasmRuntimeShape {
  /**
   * Render a single Go text/template string with a vars map. No bundle, no
   * dependency tree — pure string-in / string-out using the boilerplate Go
   * template engine plus its helper functions (sprig-style). Backs the
   * inline-preview path (`<TemplateInline>`).
   *
   * The WASM build hard-codes `OnMissingKey=ExitWithError`, so an unresolved
   * `{{ .typo }}` surfaces as a `WasmError` with `kind="internal"`. Callers
   * that need a permissive UX should map that to a placeholder string.
   *
   */
  readonly renderTemplate: (
    templateStr: string,
    varsJSON: string,
  ) => Effect.Effect<string, WasmError>

  /**
   * `renderTemplate` within `bounds`, for a preview: a render past
   * `bounds.timeLimitMillis` is stopped and fails with `kind="tookTooLong"`,
   * and only `bounds.maxChars` of the text comes back, with its whole length.
   */
  readonly renderPreview: (
    templateStr: string,
    varsJSON: string,
    bounds: RenderBounds,
  ) => Effect.Effect<RenderedText, WasmError>
}

export class WasmRuntime extends Context.Service<WasmRuntime, WasmRuntimeShape>()("WasmRuntime") {}
