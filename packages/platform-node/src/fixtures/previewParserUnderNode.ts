/** Bun doesn't hold a worker to its resourceLimits, so the heap test runs this under Node. */
import { readFileSync } from "node:fs"
import { Effect, ManagedRuntime } from "effect"
import { LIMITS } from "@runbooks/core/protocol"
import { PreviewParser } from "@runbooks/core/services/PreviewParser"
import { nodePreviewParser } from "../layers/NodePreviewParser.ts"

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
