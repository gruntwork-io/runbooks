/**
 * Node-side live implementation of {@link PreviewParser}: each preview's
 * text is read in a worker thread of its own (previewParserWorker.ts),
 * which is ended once it answers or once it passes the deadline. The parse
 * is synchronous, and texts under the most a preview takes hold their
 * thread for seconds (`]` x 65,536 for 15 s under Node 24), so only ending
 * the thread stops one, and the engine's thread waits on none.
 *
 * One text is read at a time, and a fresh worker reads each: the app's
 * built worker starts in under 0.2 s under Node, and none keeps a large
 * text's heap after it.
 */
import { Worker } from "node:worker_threads"
import { Effect, Layer, Option, Result, Schema, Semaphore } from "effect"
import { tooSlowToPreview } from "@runbooks/core/document/markdown"
import { MarkdownRefusal, TreeNode } from "@runbooks/core/document/tree"
import { MarkdownNotPreviewed, PreviewFailed } from "@runbooks/core/errors"
import { bugInRunbooks, neverRejects } from "@runbooks/core/errors/bug"
import { errorMessage } from "@runbooks/core/errors/message"
import { LIMITS } from "@runbooks/core/protocol"
import { PreviewParser, type PreviewParserShape } from "@runbooks/core/services/PreviewParser"

/**
 * How long a worker that has the text may read it, in milliseconds, before
 * it is ended and the text is refused as too slow (`tooSlow`). In the
 * app's built worker under Node 24, a README reads in 12 ms and 64 KiB of
 * the repository's docs pages in 52 ms; 64 KiB of quotes, among the
 * largest trees a preview reads, in 0.39 s.
 */
export const PREVIEW_DEADLINE_MILLIS = 2_000

/**
 * How long a worker may take to say it has the text, in milliseconds,
 * before it is ended and the preview fails: this is for one that never
 * does. Its start is not counted against the text.
 */
export const PREVIEW_START_MILLIS = 10_000

/**
 * The most previews that wait while one is read. A window asks again as
 * its text changes, and stops its last ask first; past this, a preview
 * fails at once.
 */
export const MOST_WAITING_PREVIEWS = 4

/**
 * The JS heap a worker may hold, in MB: past it, the thread ends and the
 * preview fails. The texts with the largest trees a preview reads need
 * over 128 MB and under 256 MB of old generation. A worker that reaches
 * its limit can end the whole process, as one did at 128 MB, so the old
 * generation is twice the most needed. The young one is set too: set
 * alone, the old one shrinks it, and `- a\r` x 16,384 then read in 3.1 s,
 * not 0.85 s.
 */
const WORKER_HEAP = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 }

/** What a worker is given, as its `workerData`: the text, and the most characters of tree, as JSON, it gives back. */
export const PreviewRequest = Schema.Struct({ text: Schema.String, mostTreeChars: Schema.Number })
export type PreviewRequest = typeof PreviewRequest.Type

/** What a worker says: that it has the text, then its tree, as JSON, or why there is none. */
export const PreviewReply = Schema.Union([
  Schema.TaggedStruct("Reading", {}),
  /** At most the request's `mostTreeChars` characters. */
  Schema.TaggedStruct("Previewed", { tree: Schema.String }),
  Schema.TaggedStruct("Refused", { reason: MarkdownRefusal, message: Schema.String }),
])
export type PreviewReply = typeof PreviewReply.Type

/** What a worker said, or how it failed before it could. */
type Heard<A> = A | { readonly _tag: "Failed"; readonly message: string }

/** A worker reading one text. */
interface Reading {
  readonly worker: Worker
  /** Settles once the worker has the text, or once it fails first. */
  readonly started: Promise<Heard<Extract<PreviewReply, { _tag: "Reading" }>>>
  /** Settles with its answer, or once it fails first. */
  readonly answered: Promise<Heard<Exclude<PreviewReply, { _tag: "Reading" }>>>
}

const failedWorker = (error: unknown): string =>
  `The preview's worker failed: ${errorMessage(error)}`
const endedWorker = (code: number): string =>
  `The preview's worker ended (exit code ${code}) before it answered.`
/** A message the worker does not send: its text is left out, as it may hold some of the text read. */
const UNREADABLE = "The preview's worker answered with a message it does not send."
const NOT_STARTED = `The preview's worker did not start within ${PREVIEW_START_MILLIS / 1000} seconds, and was stopped.`
const BUSY = `${MOST_WAITING_PREVIEWS} previews are waiting already, the most that may, so this one isn't read.`

const decodeReply = Schema.decodeUnknownOption(PreviewReply)
const decodeTree = Schema.decodeUnknownResult(Schema.fromJsonString(TreeNode))

/**
 * Starts a worker on `request`. Its listeners stay on until it is ended,
 * so an answer that comes right after "Reading" is kept for the wait on it.
 */
const startReading = (script: string, request: PreviewRequest): Reading => {
  const started = Promise.withResolvers<Heard<Extract<PreviewReply, { _tag: "Reading" }>>>()
  const answered = Promise.withResolvers<Heard<Exclude<PreviewReply, { _tag: "Reading" }>>>()
  // A promise settles once: what the worker does after its first word on each is ignored.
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

/** What `heard` settles with, or none once `millis` have passed. */
const within = <A>(heard: Promise<A>, millis: number): Effect.Effect<Option.Option<A>> =>
  neverRejects("a preview worker's word", () => heard).pipe(Effect.timeoutOption(millis))

/**
 * `request.text`'s tree, read in a worker of its own, which is ended once
 * this ends: once it answers, fails, passes its time, or is interrupted.
 * Its time is counted from when it has the text, so a worker's start is
 * not counted against the text.
 */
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
      // The worker refuses a tree past the bound: the engine reads no longer one it sends.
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

/**
 * Reads each preview's text in a worker started from `script`, the built
 * worker in the app (app-out/main/previewParserWorker.js), its source
 * under Bun. One text is read at a time: the next waits for it, and past
 * `MOST_WAITING_PREVIEWS` waiting, a preview fails at once.
 */
export const nodePreviewParser = (script: string) =>
  Layer.effect(
    PreviewParser,
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1)
      // Previews being read, and waiting to be.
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
