/**
 * Node-side live implementation of {@link PreviewParser}: each preview's
 * text is read in a worker thread of its own (previewParserWorker.ts),
 * which is ended once it answers or once it passes the deadline. The parse
 * is synchronous, and texts under the most a preview takes hold their
 * thread for seconds (`]` x 65,536 for 15 s under Node 24), so only ending
 * the thread stops one, and the engine's thread waits on none.
 *
 * One text is read at a time, and a fresh worker reads each: the app's
 * built worker starts in about 120 ms under Node, and none keeps a large
 * text's heap after it.
 */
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

/**
 * How long a worker that has the text may read it, in milliseconds, before
 * it is ended and the text is refused as too slow (`tooSlow`). Measured in
 * the app's built worker under Node 24 on a 16-core Apple M4 Max, idle and
 * with every core busy: a README reads in 11 to 13 ms, and 64 KiB of the
 * repository's docs pages in 51 to 59 ms, 0.11 to 0.15 s busy.
 *
 * GFM's autolink literals read a run of dots, dashes and letters with no
 * space in time that grows with the square of its length, so no deadline
 * parts every text that reads to a tree from every one that does not.
 * `a.b.` x 16,384 reads to a tree in 1.0 to 1.1 s, 1.5 to 1.7 s busy: 2 s
 * is about 1.8 times it, and a machine about twice as slow refuses it.
 * `a..` x 21,845 reads in 1.3 to 1.5 s and is refused busy, and `.` x
 * 65,536 reads in 1.9 to 2.2 s and is refused at times even idle. A text
 * refused so is still sent as written: only its preview is refused.
 *
 * It stays at 2 s: texts people write read over 13 times faster, even
 * busy, and a longer deadline would preview more such runs at the cost of
 * a longer wait, with a core busy, before each refusal.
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
 * The JS heap a worker may hold, in MB. Past it, the thread ends with
 * ERR_WORKER_OUT_OF_MEMORY, the preview fails, and the engine's process
 * goes on (previewParserHeap.test.ts): under Node 24, so did 40 of 40
 * workers held to 16 to 192 MB on `>a\n\n` x 16,384 in one process.
 *
 * The largest trees a preview reads, `>a\n\n` and `- a\r` each x 16,384,
 * read with an old generation of 224 MB and not of 208 MB, in 3 runs of
 * each. Their heap in use, young generation included, sampled every 5 ms,
 * peaked at 272 to 316 MB. So 512 MB of old generation is about 2.3 times
 * the old generation they need, and 1.6 to 1.9 times their peak heap in use.
 *
 * The young generation is held too. A read of `- a\r` x 16,384 takes about
 * 1 s, or at times over 3 s, and with the old limit alone it takes over 3 s
 * far more often: in 12 of 34 runs, across the app's built worker and a Bun
 * bundle, against 2 of 34 with both limits and 2 of 34 with none.
 */
const WORKER_HEAP = { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 }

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
