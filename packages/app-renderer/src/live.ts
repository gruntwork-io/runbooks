/**
 * The window following one session: its runbook, and each block with a
 * lifecycle, as the engine has them now, kept current from the session's
 * `Events`.
 *
 * - `GetSession` gives the start: the blocks to read, and the event its
 *   view reflects last (`sequence`). `Events` starts after it, so the
 *   window misses no change the session keeps, and takes no event the
 *   view reflects.
 * - A jump in `sequence` shows events the session dropped before the
 *   window took them, as it does when the window falls further behind than
 *   the session keeps (`Events`). What they said is lost, so the window
 *   reads the session again whole, as after a reload. Each time it reads
 *   the session again, on a jump or a reload, it skips the events still to
 *   come that the view it read reflects, as at the start: one taken again
 *   would show what it carries, older than the view's.
 * - Each batch of events says which blocks changed, and the window reads
 *   each of them again with `GetBlock` before it shows the batch: their
 *   status, actions, log and instruction come from that read, never from
 *   the event. A block whose actions change while its status stays, as a
 *   done task's while a block it waits for runs, has a
 *   `BlockActionsChanged` of its own.
 * - A block's instruction is built from the values and outputs it reads,
 *   and the window shows it only in instruction mode, as the settings give
 *   it (`Settings.instructionMode`). In the mode, an event that changes a
 *   value or an output reads every block that has an instruction again.
 *   Out of it, the event reads only the blocks it names. When the mode
 *   turns on, the window reads every block that has an instruction again,
 *   then shows the mode (`instructionMode`). Turning it off reads nothing.
 * - A block's log is its latest run's last page: a log longer than one
 *   page is read again from `total - defaultLogLimit`.
 * - Why the session holds back a reload is its view's `reloadHeld`, then
 *   each `ReloadHeldChanged`'s, which clears it when it has no `held`.
 *   That the session stopped watching is its view's `unwatched`, or the
 *   `Unwatched` event's, and nothing clears it. Why the session is not
 *   saved is its view's `notSaved`, then each `NotSavedChanged`'s, which
 *   clears it when it has no `notSaved`.
 * - What a block shows, filled (its title and description, and a display
 *   block's props), is its view's `shown`, then each `ShownChanged`'s, by
 *   the block's place in the runbook. A block with none shows its text as
 *   the runbook has it. A `ShownChanged` that hides a block, or shows it
 *   again (`ShownView.hidden`), reads that block again, as its actions
 *   change with it (a hidden task offers no run), though no event names
 *   it.
 * - The session's trust is its view's, then each `TrustChanged`'s. Each
 *   block whose status trust changes has a `BlockStatusChanged` of its own,
 *   which reads it again.
 * - The runbook is the one the window opened with until `DocumentChanged`
 *   says the session reloaded it. The window then reads the session again
 *   whole: the runbook (`GetDocument`), and the session's view
 *   (`GetSession`), from which it takes every block with a lifecycle, in
 *   place of the ones it had, and what each block shows, the trust, the
 *   held reload, why it stopped watching and the name, in place of what
 *   the batch's events say, as the view is the later. A block the runbook
 *   no longer has goes, and every other block is read again, since a
 *   block that starts over may keep its status, and what each block shows
 *   is the session's again, as places moved. At the start the window
 *   reads the runbook again too, after the session's view: a reload
 *   between its first read and the view logs no event after the view, and
 *   the hash can't tell, as a reload can keep it.
 * - A block the engine no longer has when the window reads it went with a
 *   reload after the event that named it, so the window drops it: the
 *   reload's `DocumentChanged` follows.
 * - The session's name is its view's, then each `SessionRenamed`'s. How
 *   it opened, resumed or in place of a finished session, and whether it
 *   was finished then, is its view's when the window first reads it
 *   (`opened`), which nothing changes.
 * - When the session closes, its events end, or the engine fails a read or
 *   can't be reached, the window says so (`ended`) and stops following.
 *
 * Reads run in turn, a few at a time, and the next batch, or change of the
 * mode, waits for them. The window's queue of events holds `EVENTS_AHEAD`,
 * and while it is full the client stops acking, so events that main sends
 * faster than the window reads wait in main, not in the window's memory.
 */
import { Cause, Effect, Queue, Stream } from "effect"
import {
  type BlockView,
  type DocumentView,
  type EngineClient,
  type EngineEvent,
  LIMITS,
  type NotSaved,
  type ReloadHeld,
  type SessionId,
  type SessionView,
  type ShownView,
  type TrustState,
  type Unwatched,
} from "@runbooks/core/protocol"
import { approvalOf, instructionOf, logOf } from "./byClass.ts"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { instructionModeOf, type SettingsStore } from "./settings.ts"
import { makeStore, type Store } from "./store.ts"

type BlockId = BlockView["block"]

/** A session as the window shows it. */
export interface Live {
  /** Each block with a lifecycle, by id, as the engine had it after the last batch. */
  readonly blocks: ReadonlyMap<string, BlockView>
  /**
   * The session's runbook, which the page draws: the one the window opened
   * with, until the session reloads it. Absent in a store no follower
   * publishes to.
   */
  readonly document?: DocumentView
  /**
   * Whether the window shows instructions: the instruction mode it has read
   * each block's instruction for. Absent in a store no follower publishes to.
   */
  readonly instructionMode?: boolean
  /**
   * What each block that reads a value shows, filled, by its place in the
   * runbook (`SessionView.shown`). Absent in a store no follower publishes to.
   */
  readonly shown?: ReadonlyMap<number, ShownView>
  /** The session's trust, as the engine had it after the last batch. Absent until the session is read. */
  readonly trust?: TrustState
  /** Why the session holds back a reload of its runbook, while it does. */
  readonly reloadHeld?: ReloadHeld
  /** Why the session watches nothing, once it stopped. */
  readonly unwatched?: Unwatched
  /** Why the session is not saved, while it isn't. */
  readonly notSaved?: NotSaved
  /** What the person calls the session, as the engine had it after the last batch. Absent until the session is read. */
  readonly name?: string
  /** How the session opened, as its view said when the window first read it. Absent until then. */
  readonly opened?: Opened
  /** Why the window no longer follows the session, when it doesn't. */
  readonly ended?: string
}

/**
 * How a session opened: the saved session the engine resumed as it, the
 * finished one it started in place of, and when the session itself had
 * been finished, each as its view says (`SessionView`).
 */
export type Opened = Pick<SessionView, "resumed" | "previousFinished" | "finished">

/** What one batch of events says to read again. */
interface Stale {
  readonly blocks: Set<BlockId>
  /** A value or an output changed, so every block's instruction may have. */
  readers: boolean
  /** The instruction mode the batch's last change of it gives, if one does. */
  instructionMode: boolean | undefined
  /** What the batch's `ShownChanged`s give, in order: a later one for a place replaces an earlier. */
  readonly shown: ShownView[]
  /** The trust the batch's last `TrustChanged` gives, if one does. */
  trust: TrustState | undefined
  /**
   * Anything may have changed: the session reloaded its runbook, or events
   * were dropped. The window reads the session again whole, and takes
   * nothing else the batch says but the mode and that the session closed.
   */
  session: boolean
  /** What the batch's last `ReloadHeldChanged` gives, if one does: `now` absent clears it. */
  held: { readonly now: ReloadHeld | undefined } | undefined
  /** What the batch's `Unwatched` gives, if one does. */
  unwatched: Unwatched | undefined
  /** What the batch's last `NotSavedChanged` gives, if one does: `now` absent clears it. */
  notSaved: { readonly now: NotSaved | undefined } | undefined
  /** The name the batch's last `SessionRenamed` gives, if one does. */
  name: string | undefined
  closed: boolean
}

const READS_AT_ONCE = 4

/** The events the window's queue holds: enough for a round of reads to gather a burst, such as a command's log lines. */
export const EVENTS_AHEAD = 256

const CLOSED = failureLines(", so the window shows it as it was left").closed

const STOPPED = failureLines(", so the window stopped following this runbook")

/** Marks what `event` changed in `stale`. `approvals` finds the block an approval is for. */
function mark(
  event: EngineEvent,
  stale: Stale,
  approvals: (approval: string) => BlockId | undefined,
) {
  switch (event._tag) {
    case "BlockStatusChanged":
    case "BlockActionsChanged":
    case "LogLines":
    case "FilesChanged":
    case "FilesOnDiskChanged":
    case "CredentialChanged":
    case "CredentialStartedOver":
    case "QuestionChanged":
    case "NoticesChanged":
    case "MarkedDoneChanged":
      stale.blocks.add(event.block)
      return
    case "OutputsPublished":
    case "OutputsWithdrawn":
    case "FieldsChanged":
      stale.blocks.add(event.block)
      stale.readers = true
      return
    case "ApprovalRequested":
      stale.blocks.add(event.approval.block)
      return
    case "ApprovalResolved": {
      const block = approvals(event.approval)
      if (block !== undefined) stale.blocks.add(block)
      return
    }
    case "SessionClosed":
      stale.closed = true
      return
    case "TrustChanged":
      stale.trust = event.trust
      return
    case "DocumentChanged":
      stale.session = true
      return
    case "ReloadHeldChanged":
      stale.held = { now: event.held }
      return
    case "Unwatched":
      stale.unwatched = { message: event.message }
      return
    case "ShownChanged":
      stale.shown.push(event.shown)
      return
    // The session's warnings are not drawn yet.
    case "Warning":
      return
    case "NotSavedChanged":
      stale.notSaved = { now: event.notSaved }
      return
    // Nothing draws that the session finished yet. What finished it has its own
    // event in the same step, which reads its block: a run's `BlockStatusChanged`,
    // or a mark's `MarkedDoneChanged`.
    case "SessionFinished":
      return
    case "SessionRenamed":
      stale.name = event.name
      return
    default: {
      const unhandled: never = event
      throw new Error(`The window has no reading for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The blocks in `view` that have a lifecycle, which the window follows. */
const withLifecycle = (view: SessionView): ReadonlyArray<BlockId> =>
  view.blocks.flatMap((block) => (hasLifecycle(block.class) ? [block.block] : []))

/** Whether a block of `kind` has a lifecycle: a display block has none. */
function hasLifecycle(kind: SessionView["blocks"][number]["class"]): boolean {
  switch (kind) {
    case "form":
    case "task":
    case "credential":
      return true
    case "display":
      return false
    default: {
      const unhandled: never = kind
      throw new Error(`The window has no lifecycle of the class ${String(unhandled)}.`)
    }
  }
}

/** What each block in `view` shows, by its place. */
const shownOf = (view: SessionView): ReadonlyMap<number, ShownView> =>
  new Map(view.shown.map((one) => [one.index, one]))

/** A block's view, with its latest run's last page of log. */
const readBlock = (engine: EngineClient, session: SessionId, block: BlockId) =>
  Effect.gen(function* () {
    const view = yield* engine.GetBlock({ session, block })
    const log = logOf(view)
    if (log === undefined || log.total <= log.lines.length) return view
    return yield* engine.GetBlock({
      session,
      block,
      logOffset: log.total - LIMITS.defaultLogLimit,
    })
  })

type Events = ReturnType<EngineClient["Events"]>

/** What the window follows, in turn: each event, and each change of the instruction mode. */
type Change = Stream.Success<Events> | boolean

/**
 * Offers to `modes` the instruction mode each time `settings` change it
 * from `shown`, the mode the window shows, until the scope closes: first
 * the mode now, if they changed it before.
 */
const offerInstructionModes = (
  settings: SettingsStore,
  shown: boolean,
  modes: Queue.Queue<boolean>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let last = shown
      const offer = () => {
        const now = instructionModeOf(settings)
        if (now === last) return
        last = now
        Queue.offerUnsafe(modes, now)
      }
      offer()
      return settings.subscribe(offer)
    }),
    (unsubscribe) => Effect.sync(unsubscribe),
  )

/**
 * Follows `session`, whose runbook the window opened as `opened`, in the
 * instruction mode `settings` give, calling `publish` with what to show at
 * the start and after each batch of events or change of the mode.
 */
export const follow = (
  engine: EngineClient,
  session: SessionId,
  opened: DocumentView,
  settings: SettingsStore,
  publish: (live: Live) => void,
): Effect.Effect<void> => {
  const blocks = new Map<string, BlockView>()
  const read = (ids: Iterable<BlockId>) =>
    Effect.forEach(
      ids,
      (block) =>
        readBlock(engine, session, block).pipe(
          Effect.map((view) => blocks.set(block, view)),
          Effect.catchTag("UnknownBlock", () => Effect.sync(() => blocks.delete(block))),
        ),
      { concurrency: READS_AT_ONCE, discard: true },
    )
  const approvalFor = (approval: string) =>
    [...blocks.values()].find((view) => approvalOf(view)?.approval === approval)?.block
  let instructionMode = false
  let shown: ReadonlyMap<number, ShownView> = new Map()
  let trust: TrustState | undefined
  let document = opened
  let held: ReloadHeld | undefined
  let unwatched: Unwatched | undefined
  let notSaved: NotSaved | undefined
  let name: string | undefined
  let openedAs: Opened | undefined
  /** Takes what `view` gives of the session itself, at the start and each time the window reads it again. */
  const take = (view: SessionView) => {
    shown = shownOf(view)
    trust = view.trust
    held = view.reloadHeld
    unwatched = view.unwatched
    notSaved = view.notSaved
    name = view.name
  }
  const show = (ended?: string) =>
    publish({
      blocks: new Map(blocks),
      document,
      instructionMode,
      shown,
      ...(trust === undefined ? {} : { trust }),
      ...(held === undefined ? {} : { reloadHeld: held }),
      ...(unwatched === undefined ? {} : { unwatched }),
      ...(notSaved === undefined ? {} : { notSaved }),
      ...(name === undefined ? {} : { name }),
      ...(openedAs === undefined ? {} : { opened: openedAs }),
      ...(ended === undefined ? {} : { ended }),
    })
  return Effect.gen(function* () {
    instructionMode = instructionModeOf(settings)
    const view = yield* engine.GetSession({ session })
    take(view)
    openedAs = {
      ...(view.resumed === undefined ? {} : { resumed: view.resumed }),
      ...(view.previousFinished === undefined ? {} : { previousFinished: view.previousFinished }),
      ...(view.finished === undefined ? {} : { finished: view.finished }),
    }
    document = yield* engine.GetDocument({ session })
    yield* read(withLifecycle(view))
    const events = yield* Queue.bounded<Stream.Success<Events>, Stream.Error<Events> | Cause.Done>(
      EVENTS_AHEAD,
    )
    // Started at once, so the window follows the events by the time it shows the session.
    yield* Effect.forkScoped(
      Stream.runIntoQueue(
        engine.Events({
          session,
          ...(view.sequence === undefined ? {} : { after: view.sequence }),
        }),
        events,
      ),
      { startImmediately: true },
    )
    // Only the latest mode matters, and the settings' listener never waits.
    const modes = yield* Queue.sliding<boolean>(1)
    yield* offerInstructionModes(settings, instructionMode, modes)
    show()
    let closed = false
    /**
     * The sequence of the next event to take: one past the last taken, or
     * past the view the window last read again. A later one shows events
     * dropped before it.
     */
    let next = view.sequence === undefined ? 0 : view.sequence + 1
    const changes: Stream.Stream<Change, Stream.Error<Events>> = Stream.merge(
      Stream.fromQueue(events),
      Stream.fromQueue(modes),
      // The modes never end; the session's events do.
      { haltStrategy: "left" },
    )
    yield* Stream.runForEachArray(changes, (batch) =>
      Effect.gen(function* () {
        const stale: Stale = {
          blocks: new Set(),
          readers: false,
          instructionMode: undefined,
          shown: [],
          trust: undefined,
          session: false,
          held: undefined,
          unwatched: undefined,
          notSaved: undefined,
          name: undefined,
          closed: false,
        }
        for (const change of batch)
          if (typeof change === "boolean") stale.instructionMode = change
          // One before `next` is in a view the window read again after an earlier event.
          else if (change.sequence >= next) {
            if (change.sequence !== next) stale.session = true
            next = change.sequence + 1
            mark(change.event, stale, approvalFor)
          }
        const mode = stale.instructionMode ?? instructionMode
        if (stale.session) {
          const now = yield* engine.GetSession({ session })
          // The stream goes on, rather than starting again after `now`: the
          // events it brings that `now` reflects are skipped, which comes to
          // the same, without stopping it or asking main again for what it
          // sent.
          if (now.sequence !== undefined) next = now.sequence + 1
          document = yield* engine.GetDocument({ session })
          blocks.clear()
          take(now)
          yield* read(withLifecycle(now))
        } else {
          // A block that hides or shows again offers other actions, so it is read again.
          for (const one of stale.shown) {
            const id = document.blocks[one.index]?.id
            if (
              id !== undefined &&
              blocks.has(id) &&
              (shown.get(one.index)?.hidden === true) !== (one.hidden === true)
            )
              stale.blocks.add(id)
          }
          if (stale.shown.length > 0)
            shown = new Map([...shown, ...stale.shown.map((one) => [one.index, one] as const)])
          // Out of the mode no instruction shows. One the window holds may be stale when the mode turns on.
          if (mode && (stale.readers || !instructionMode))
            for (const [, known] of blocks)
              if (instructionOf(known) !== undefined) stale.blocks.add(known.block)
          yield* read(stale.blocks)
          trust = stale.trust ?? trust
          if (stale.held !== undefined) held = stale.held.now
          unwatched = stale.unwatched ?? unwatched
          if (stale.notSaved !== undefined) notSaved = stale.notSaved.now
          name = stale.name ?? name
        }
        instructionMode = mode
        closed ||= stale.closed
        show(closed ? CLOSED : undefined)
      }),
    )
    if (!closed) show(CLOSED)
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      UnknownSession: () => Effect.sync(() => show(CLOSED)),
      UnknownSequence: (error) =>
        Effect.sync(() =>
          show(
            `The engine has logged no event ${error.after} in this runbook's session, so the window stopped following it.`,
          ),
        ),
      // The window is a person, whom the agent access check never refuses; this says so if it ever does.
      Forbidden: (error) => Effect.sync(() => show(STOPPED.refused(error.command))),
      RpcClientError: (error) => Effect.sync(() => show(STOPPED.unanswered(error))),
    }),
    // A defect, as a block's instruction throwing makes in every read. Unmounting interrupts.
    catchUnlessInterrupted((cause) => Effect.sync(() => show(STOPPED.failed(cause)))),
  )
}

/** What the window shows of the session now, for React to read (`useSyncExternalStore`). */
export type LiveStore = Store<Live>

/** A store that shows no block until `set` is called, as `follow`'s `publish`. */
export const makeLiveStore = (): LiveStore & { readonly set: (live: Live) => void } =>
  makeStore<Live>({ blocks: new Map() })
