/**
 * What reads a person's markdown into the tree a preview draws
 * (`PreviewMarkdown`, `previewTree`). The parse is synchronous, and some
 * texts under the most a preview takes hold its thread for seconds, which
 * no count of the text's parts catches, so where it runs decides what
 * waits on it: the app reads each text in a worker thread that it stops at
 * a deadline (`nodePreviewParser`).
 *
 * Unprovided, a text is read in process, on the caller's thread, with no
 * deadline: the CLI's engine, where no person previews, and the engine's
 * tests.
 */
import { Context, Effect, Result } from "effect"
import { previewTree } from "../document/markdown.ts"
import type { TreeNode } from "../document/tree.ts"
import { MarkdownNotPreviewed, type PreviewFailed } from "../errors/index.ts"

export interface PreviewParserShape {
  /**
   * `text`'s tree, at most `mostTreeChars` characters as JSON, as
   * `previewTree` reads it. `text` is at most
   * `LIMITS.maxPreviewMarkdownChars` characters, as `PreviewMarkdown`'s
   * payload is.
   *
   * - `MarkdownNotPreviewed` for a text a preview does not draw: `reason`
   *   says why.
   * - `PreviewFailed` when what reads the text failed, not for anything
   *   in the text.
   */
  readonly parse: (
    text: string,
    mostTreeChars: number,
  ) => Effect.Effect<TreeNode, MarkdownNotPreviewed | PreviewFailed>
}

/** Reads the text on the caller's thread, which waits as long as the parse takes. */
const inProcess: PreviewParserShape = {
  parse: (text, mostTreeChars) =>
    Effect.suspend(() =>
      Effect.fromResult(
        Result.mapError(
          previewTree(text, mostTreeChars),
          (refused) => new MarkdownNotPreviewed(refused),
        ),
      ),
    ),
}

export const PreviewParser = Context.Reference<PreviewParserShape>("PreviewParser", {
  defaultValue: () => inProcess,
})
