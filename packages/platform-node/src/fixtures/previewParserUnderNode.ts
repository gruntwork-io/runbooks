/**
 * Previews read through `nodePreviewParser` under Node, which holds a
 * worker to its `resourceLimits` as Bun does not: for the worker's heap
 * test (`../integration/layers/previewParserHeap.test.ts`), which bundles
 * this and the worker for Node and runs it there.
 *
 * Its arguments are pairs of a worker script and a file holding a text.
 * For each pair, in order, it prints one line of JSON: the type of the
 * preview's tree's root, why the text was refused, or how reading it
 * failed. Then it exits 0, so a worker that ran out of heap did not end
 * this process.
 */
import { readFileSync } from "node:fs"
import { Effect, ManagedRuntime } from "effect"
import { LIMITS } from "@runbooks/core/protocol"
import { PreviewParser } from "@runbooks/core/services/PreviewParser"
import { nodePreviewParser } from "../layers/NodePreviewParser.ts"

/** The engine's bound on a preview's tree, as JSON. */
const MOST_TREE_CHARS = 24 * LIMITS.maxPreviewMarkdownChars

const pairs = process.argv.slice(2)
for (let at = 0; at + 1 < pairs.length; at += 2) {
  const runtime = ManagedRuntime.make(nodePreviewParser(pairs[at]!))
  const text = readFileSync(pairs[at + 1]!, "utf8")
  const outcome = await runtime.runPromise(
    Effect.gen(function* () {
      const parser = yield* PreviewParser
      return yield* parser.parse(text, MOST_TREE_CHARS)
    }).pipe(
      Effect.map((tree) => ({ _tag: "Tree", type: tree.type })),
      Effect.catchTags({
        MarkdownNotPreviewed: ({ reason }) => Effect.succeed({ _tag: "Refused", reason }),
        PreviewFailed: ({ message }) => Effect.succeed({ _tag: "Failed", message }),
      }),
    ),
  )
  await runtime.dispose()
  console.log(JSON.stringify(outcome))
}
