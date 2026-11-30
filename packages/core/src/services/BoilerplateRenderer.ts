import { Context, Effect } from "effect"
import type { OutputFolderNotEmptyError, RenderError } from "../errors/index.ts"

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
   *
   * With `timeLimitMillis`, as a preview's render has, a render that takes
   * longer is stopped and fails with `RenderError`'s `tookTooLong`. Only
   * the render itself is timed, not its wait for another's.
   */
  readonly renderFileStrict: (
    templateContent: string,
    variables: Record<string, unknown>,
    timeLimitMillis?: number,
  ) => Effect.Effect<string, RenderError>

  /**
   * Render the template folder `templateDir`, with its dependencies, with
   * `variables` into `outputDir`. Everything it writes stays inside
   * `outputDir`. `outputDir` must be empty or not there yet: one that holds
   * anything fails with OutputFolderNotEmptyError before anything is
   * written, since a link already in it could lead a file out of it.
   */
  readonly renderTemplate: (
    templateDir: string,
    outputDir: string,
    variables: Record<string, unknown>,
  ) => Effect.Effect<void, RenderError | OutputFolderNotEmptyError>
}

export class BoilerplateRenderer extends Context.Service<
  BoilerplateRenderer,
  BoilerplateRendererShape
>()("BoilerplateRenderer") {}
