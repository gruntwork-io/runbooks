import { Context, Effect } from "effect"
import type { OutputFolderNotEmptyError, RenderError } from "../errors/index.ts"
import type { RenderBounds, RenderedText } from "./WasmRuntime.ts"

export interface BoilerplateRendererShape {
  /**
   * Render a single Go text/template string, leniently: a template-level
   * failure (missing key, parse error, unknown function) renders as a
   * one-line `[template error: ...]` marker instead of failing. Meant for
   * previews (`<TemplateInline>`, View Source, instruction mode). Anything
   * that will be executed must use `renderFileStrict` instead.
   */
  readonly renderFile: (
    templateContent: string,
    variables: Record<string, unknown>,
  ) => Effect.Effect<string, RenderError>

  /**
   * Render a single Go text/template string, strictly: every failure,
   * including template-level ones, fails with `RenderError`. Use this for
   * content that will be executed, such as Command/Check scripts.
   */
  readonly renderFileStrict: (
    templateContent: string,
    variables: Record<string, unknown>,
  ) => Effect.Effect<string, RenderError>

  /**
   * `renderFileStrict` within `bounds`, for a preview: a render past
   * `bounds.timeLimitMillis` is stopped and fails with `RenderError`'s
   * `tookTooLong`, timed from when it has the renderer, not while it waits
   * for another's. Only `bounds.maxChars` of the text comes back, with its
   * whole length, so a large text never reaches the caller whole.
   */
  readonly renderPreview: (
    templateContent: string,
    variables: Readonly<Record<string, unknown>>,
    bounds: RenderBounds,
  ) => Effect.Effect<RenderedText, RenderError>

  /**
   * Render the template folder `templateDir`, with its dependencies, with
   * `variables` into `outputDir`. Everything it writes stays inside
   * `outputDir`. `outputDir` must be empty or not there yet: one that holds
   * anything fails with OutputFolderNotEmptyError before anything is
   * written, since a link already in it could lead a file out of it.
   * `readRoot` is the folder its local dependencies may be in, which holds
   * them: one outside it, or not there, fails with RenderError before
   * anything is written. Absent: `templateDir`.
   */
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
