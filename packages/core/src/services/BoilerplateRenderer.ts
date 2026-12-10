import { Context, Effect } from "effect"
import type { OutputFolderNotEmptyError, RenderError } from "../errors/index.ts"
import type { RenderBounds, RenderedText } from "./WasmRuntime.ts"

export interface BoilerplateRendererShape {
  readonly renderFile: (
    templateContent: string,
    variables: Record<string, unknown>,
  ) => Effect.Effect<string, RenderError>

  readonly renderFileStrict: (
    templateContent: string,
    variables: Record<string, unknown>,
  ) => Effect.Effect<string, RenderError>

  readonly renderPreview: (
    templateContent: string,
    variables: Readonly<Record<string, unknown>>,
    bounds: RenderBounds,
  ) => Effect.Effect<RenderedText, RenderError>

  readonly renderTemplate: (
    templateDir: string,
    outputDir: string,
    variables: Record<string, unknown>,
    readRoot?: string,
  ) => Effect.Effect<void, RenderError | OutputFolderNotEmptyError>
}

export class BoilerplateRenderer extends Context.Service<
  BoilerplateRenderer,
  BoilerplateRendererShape
>()("BoilerplateRenderer") {}
