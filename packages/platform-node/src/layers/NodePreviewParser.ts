import { Worker } from "node:worker_threads"
import { Effect, Layer, Option, Result, Schema, Semaphore } from "effect"
import { tooSlowToPreview } from "@runbooks/core/document/markdown"
import { TreeNode } from "@runbooks/core/document/tree"
import { MarkdownNotPreviewed, PreviewFailed } from "@runbooks/core/errors"
import { bugInRunbooks, neverRejects } from "@runbooks/core/errors/bug"
import { errorMessage } from "@runbooks/core/errors/message"
import { LIMITS } from "@runbooks/core/protocol"
import { PreviewParser, type PreviewParserShape } from "@runbooks/core/services/PreviewParser"
import { PreviewReply, type PreviewRequest } from "./previewParserMessages.ts"

/** GFM autolink literals read a spaceless run of dots, dashes and letters in quadratic time. */
export const PREVIEW_DEADLINE_MILLIS = 2_000

export const PREVIEW_START_MILLIS = 10_000

export const MOST_WAITING_PREVIEWS = 4

const WORKER_HEAP = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 }

type Heard<A> = A | { readonly _tag: "Failed"; readonly message: string }

interface Reading {
  readonly worker: Worker
  readonly started: Promise<Heard<Extract<PreviewReply, { _tag: "Reading" }>>>
  readonly answered: Promise<Heard<Exclude<PreviewReply, { _tag: "Reading" }>>>
}

const failedWorker = (error: unknown): string =>
  `The preview's worker failed: ${errorMessage(error)}`
const endedWorker = (code: number): string =>
  `The preview's worker ended (exit code ${code}) before it answered.`
const UNREADABLE = "The preview's worker answered with a message it does not send."
const NOT_STARTED = `The preview's worker did not start within ${PREVIEW_START_MILLIS / 1000} seconds, and was stopped.`
const BUSY = `${MOST_WAITING_PREVIEWS} previews are waiting already, the most that may, so this one isn't read.`

const decodeReply = Schema.decodeUnknownOption(PreviewReply)
const decodeTree = Schema.decodeUnknownResult(Schema.fromJsonString(TreeNode))

const startReading = (script: string, request: PreviewRequest): Reading => {
  const started = Promise.withResolvers<Heard<Extract<PreviewReply, { _tag: "Reading" }>>>()
  const answered = Promise.withResolvers<Heard<Exclude<PreviewReply, { _tag: "Reading" }>>>()
  const fail = (message: string) => {
    started.resolve({ _tag: "Failed", message })
    answered.resolve({ _tag: "Failed", message })
  }
  const worker = new Worker(script, {
    workerData: request,
    resourceLimits: WORKER_HEAP,
  })
  worker.on("message", (message: unknown) => {
    const reply = decodeReply(message)
    if (Option.isNone(reply)) return fail(UNREADABLE)
    switch (reply.value._tag) {
      case "Reading":
        return started.resolve(reply.value)
      case "Previewed":
      case "Refused":
        started.resolve({ _tag: "Reading" })
        return answered.resolve(reply.value)
      default: {
        const unhandled: never = reply.value
        return fail(`${UNREADABLE} (${String((unhandled as { readonly _tag: unknown })._tag)})`)
      }
    }
  })
  worker.on("error", (error: Error) => fail(failedWorker(error)))
  worker.on("exit", (code: number) => fail(endedWorker(code)))
  return { worker, started: started.promise, answered: answered.promise }
}

const within = <A>(heard: Promise<A>, millis: number): Effect.Effect<Option.Option<A>> =>
  neverRejects("a preview worker's word", () => heard).pipe(Effect.timeoutOption(millis))

const readInWorker = Effect.fnUntraced(function* (script: string, request: PreviewRequest) {
  const reading = yield* Effect.acquireRelease(
    Effect.try({
      try: () => startReading(script, request),
      catch: (error) => new PreviewFailed({ message: failedWorker(error) }),
    }),
    ({ worker }) =>
      Effect.sync(() => {
        void worker.terminate()
      }),
  )
  const started = yield* within(reading.started, PREVIEW_START_MILLIS)
  if (Option.isNone(started)) return yield* new PreviewFailed({ message: NOT_STARTED })
  if (started.value._tag === "Failed")
    return yield* new PreviewFailed({ message: started.value.message })
  const answered = yield* within(reading.answered, PREVIEW_DEADLINE_MILLIS)
  if (Option.isNone(answered))
    return yield* new MarkdownNotPreviewed(tooSlowToPreview(PREVIEW_DEADLINE_MILLIS))
  const answer = answered.value
  switch (answer._tag) {
    case "Failed":
      return yield* new PreviewFailed({ message: answer.message })
    case "Refused":
      return yield* new MarkdownNotPreviewed({ reason: answer.reason, message: answer.message })
    case "Previewed": {
      const tree = answer.tree.length > request.mostTreeChars ? undefined : decodeTree(answer.tree)
      if (tree === undefined || Result.isFailure(tree))
        return yield* new PreviewFailed({ message: UNREADABLE })
      return tree.success
    }
    default: {
      const unhandled: never = answer
      return yield* bugInRunbooks(
        `a preview worker's ${String((unhandled as { readonly _tag: unknown })._tag)} answer has no case here`,
      )
    }
  }
}, Effect.scoped)

export const nodePreviewParser = (script: string) =>
  Layer.effect(
    PreviewParser,
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1)
      let held = 0
      return {
        parse: (text, mostTreeChars) =>
          Effect.suspend(() => {
            if (text.length > LIMITS.maxPreviewMarkdownChars)
              return bugInRunbooks(
                `a preview's text of ${text.length} characters reached the worker, past the ${LIMITS.maxPreviewMarkdownChars} PreviewMarkdown takes`,
              )
            if (held > MOST_WAITING_PREVIEWS)
              return Effect.fail(new PreviewFailed({ message: BUSY }))
            held += 1
            return readInWorker(script, { text, mostTreeChars }).pipe(
              lock.withPermits(1),
              Effect.ensuring(
                Effect.sync(() => {
                  held -= 1
                }),
              ),
            )
          }),
      } satisfies PreviewParserShape
    }),
  )
