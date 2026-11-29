/**
 * One render of a block's preview (`preview` in the block contract): what
 * it renders, with what, and within which bounds. When it renders, and
 * which render wins, is the session's (session.ts).
 */
import { Effect, Option, Redacted } from "effect"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import { maskOutput } from "../domain/exec/outputValues.ts"
import type { RenderError } from "../errors/index.ts"
import { type Held, reveal } from "./held.ts"
import { LIMITS, type PreviewView } from "./protocol.ts"

/** What one render renders. Its variables hold no sensitive value: each is `<redacted>`. */
export interface PreviewRequest {
  readonly file: string
  readonly template: string
  readonly variables: Readonly<Record<string, unknown>>
}

/** Renders `template` with `variables` strictly, as `BoilerplateRenderer.renderFileStrict` does. */
export type RenderPreview = (
  template: string,
  variables: Readonly<Record<string, unknown>>,
) => Effect.Effect<string, RenderError>

/** A held value as a preview shows it: a sensitive one `<redacted>`, or empty when it is, as a fill shows it. */
const shown = <A extends FieldValue>(held: Held<A>): A | string =>
  held.sensitive ? maskOutput(Redacted.make(templateText(reveal(held)))) : held.value

/**
 * The variables a preview's template gets, in the shape Template's run
 * gives its own (`templateVariables`): each value at the top level and
 * under `inputs`, and each output it reads under `outputs.<block>.<key>`.
 * Each is data, never a template. `inputs` and `outputs` last, so a value
 * of either name is only under `inputs`.
 */
export function previewVariables(
  values: ReadonlyMap<string, Held<FieldValue>>,
  outputs: ReadonlyMap<string, ReadonlyMap<string, Held<string>>>,
): Record<string, unknown> {
  // Entries, not assignment: a field named `__proto__` is a key like any other.
  const inputs = Object.fromEntries(Array.from(values, ([name, held]) => [name, shown(held)]))
  const read = Object.fromEntries(
    Array.from(outputs, ([block, keys]) => [
      block,
      Object.fromEntries(Array.from(keys, ([key, held]) => [key, shown(held)])),
    ]),
  )
  return { ...inputs, inputs, outputs: read }
}

/** `text` cut to `LIMITS.maxPreviewChars`, never inside a character a surrogate pair makes. */
export function cutPreview(text: string): { readonly text: string; readonly cut?: number } {
  if (text.length <= LIMITS.maxPreviewChars) return { text }
  const high = text.charCodeAt(LIMITS.maxPreviewChars - 1)
  const at = high >= 0xd800 && high <= 0xdbff ? LIMITS.maxPreviewChars - 1 : LIMITS.maxPreviewChars
  return { text: text.slice(0, at), cut: text.length - at }
}

/**
 * The renderer's start, before a preview's render: a render of nothing,
 * which takes no time once the renderer has started, and as long as its
 * start takes before (the WASM's worker loads in about a second). The time
 * limit is the template's, so its clock starts after this.
 */
const START = ""

/**
 * Renders `request` within the preview's bounds: a template over
 * `LIMITS.maxPreviewChars` is not rendered, a text over it is cut, and a
 * render past `LIMITS.previewTimeLimitMillis` is stopped, the renderer's
 * start (`START`) not counted. A failure is the renderer's message, cut as
 * a text is.
 */
export const renderPreview = (
  render: RenderPreview,
  { file, template, variables }: PreviewRequest,
): Effect.Effect<PreviewView> =>
  template.length > LIMITS.maxPreviewChars
    ? Effect.succeed({ _tag: "TooLarge", file })
    : render(START, {}).pipe(
        Effect.andThen(
          render(template, variables).pipe(Effect.timeoutOption(LIMITS.previewTimeLimitMillis)),
        ),
        Effect.map((rendered): PreviewView =>
          Option.isNone(rendered)
            ? { _tag: "TookTooLong", file }
            : { _tag: "Rendered", file, ...cutPreview(rendered.value) },
        ),
        Effect.catch((error) =>
          Effect.succeed<PreviewView>({
            _tag: "Failed",
            file,
            message: cutPreview(error.message).text,
          }),
        ),
      )
