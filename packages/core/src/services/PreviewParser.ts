import { Context, Effect, Result } from "effect"
import { previewTree } from "../document/markdown.ts"
import type { TreeNode } from "../document/tree.ts"
import { MarkdownNotPreviewed, type PreviewFailed } from "../errors/index.ts"

export interface PreviewParserShape {
  readonly parse: (
    text: string,
    mostTreeChars: number,
  ) => Effect.Effect<TreeNode, MarkdownNotPreviewed | PreviewFailed>
}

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
