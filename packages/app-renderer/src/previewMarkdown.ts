import { Effect } from "effect"
import { type DocumentView, type EngineClient, LIMITS } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

export type Previewed =
  | { readonly _tag: "Previewed"; readonly tree: DocumentView["tree"] }
  | { readonly _tag: "Refused"; readonly said: string }
  | { readonly _tag: "Failed"; readonly said: string }

const NOT_PREVIEWED = failureLines("")

const refused = (why: string): Previewed => ({
  _tag: "Refused",
  said: `${why} It is sent as written.`,
})

const failed = (why: string): Previewed => ({ _tag: "Failed", said: `Couldn't preview: ${why}` })

export const previewMarkdown = (engine: EngineClient, text: string): Effect.Effect<Previewed> =>
  text.length > LIMITS.maxPreviewMarkdownChars
    ? Effect.succeed(
        refused(
          `The text is over ${LIMITS.maxPreviewMarkdownChars.toLocaleString("en-US")} characters, the most a preview reads, so it isn't previewed.`,
        ),
      )
    : engine.PreviewMarkdown({ text }).pipe(
        Effect.map((tree): Previewed => ({ _tag: "Previewed", tree })),
        Effect.catchTags({
          MarkdownNotPreviewed: (error) => Effect.succeed(refused(error.message)),
          PreviewFailed: (error) => Effect.succeed(failed(error.message)),
          Forbidden: (error) => Effect.succeed(failed(NOT_PREVIEWED.refused(error.command))),
          RpcClientError: (error) => Effect.succeed(failed(NOT_PREVIEWED.unanswered(error))),
        }),
        catchUnlessInterrupted((cause) => Effect.succeed(failed(NOT_PREVIEWED.failed(cause)))),
      )
