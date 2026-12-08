/**
 * A form's Preview of a text that is markdown (`FieldView.markdown`): the
 * window asks the engine (`PreviewMarkdown`), which parses the text so the
 * window has no parser, and gives the tree the walk draws, or the words to
 * show for why there is none.
 *
 * The run sends the text as written, so a text that is not previewed says
 * so (`Refused`): the engine's words for a text it does not read
 * (`MarkdownNotPreviewed`), or the window's for one over the most a
 * preview takes, which the engine's protocol refuses and which is never
 * sent. A failure of what reads the text (`PreviewFailed`) is `Failed`, in
 * its words. Any other failure, such as no answer, is `Failed`, in the
 * words every ask the window makes says it in (`failureLines`).
 */
import { Effect } from "effect"
import { type DocumentView, type EngineClient, LIMITS } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

/** What came of asking for a text's preview. */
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

/** Asks the engine for the preview of `text`, which is the text a run would send. */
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
