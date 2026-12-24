import { Cause, Effect, Queue, Schema, Stream } from "effect"
import {
  approvalOf,
  type BlockView,
  type DocumentView,
  type EngineClient,
  type EngineEvent,
  instructionOf,
  LIMITS,
  logOf,
  type NotSaved,
  type ReloadHeld,
  type RunbookOnDisk,
  type SessionId,
  type SessionView,
  type ShownView,
  TickKey,
  type TrustState,
  type Unwatched,
} from "@runbooks/core/protocol"
import { celebrate } from "@runbooks/ui/celebrate"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { instructionModeOf, type SettingsStore } from "./settings.ts"
import { makeStore, type Store } from "./store.ts"

type BlockId = BlockView["block"]

const toTick = Schema.decodeSync(TickKey)

export interface Live {
  readonly blocks: ReadonlyMap<string, BlockView>
  readonly document?: DocumentView
  readonly instructionMode?: boolean
  readonly shown?: ReadonlyMap<number, ShownView>
  readonly generated?: ReadonlySet<string>
  readonly trust?: TrustState
  readonly reloadHeld?: ReloadHeld
  readonly reloadsOnSave?: true
  readonly runbookOnDisk?: RunbookOnDisk
  readonly unwatched?: Unwatched
  readonly notSaved?: NotSaved
  readonly ticks?: ReadonlyMap<TickKey, boolean>
  readonly name?: string
  readonly opened?: Opened
  readonly ended?: string
}

export type Opened = Pick<SessionView, "resumed" | "previousFinished" | "finished">

interface Stale {
  readonly blocks: Set<BlockId>
  readers: boolean
  instructionMode: boolean | undefined
  readonly shown: ShownView[]
  trust: TrustState | undefined
  session: boolean
  held: { readonly now: ReloadHeld | undefined } | undefined
  onDisk: { readonly now: RunbookOnDisk | undefined } | undefined
  unwatched: Unwatched | undefined
  notSaved: { readonly now: NotSaved | undefined } | undefined
  readonly ticks: Array<readonly [TickKey, boolean]>
  name: string | undefined
  finished: boolean
  closed: boolean
}

const READS_AT_ONCE = 4

export const EVENTS_AHEAD = 256

const CLOSED = failureLines(", so the window shows it as it was left").closed

const STOPPED = failureLines(", so the window stopped following this runbook")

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
    case "SavedLoginRefused":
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
    case "RunbookOnDiskChanged":
      stale.onDisk = { now: event.runbookOnDisk }
      return
    case "Unwatched":
      stale.unwatched = { message: event.message }
      return
    case "ShownChanged":
      stale.shown.push(event.shown)
      return
    case "Warning":
      return
    case "NotSavedChanged":
      stale.notSaved = { now: event.notSaved }
      return
    case "SessionFinished":
      stale.finished = true
      return
    case "SessionRenamed":
      stale.name = event.name
      return
    case "TickChanged":
      stale.ticks.push([event.tick, event.ticked])
      return
    default: {
      const unhandled: never = event
      throw new Error(`The window has no reading for ${JSON.stringify(unhandled)}.`)
    }
  }
}

const withLifecycle = (view: SessionView): ReadonlyArray<BlockId> =>
  view.blocks.flatMap((block) => (hasLifecycle(block.class) ? [block.block] : []))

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

const shownOf = (view: SessionView): ReadonlyMap<number, ShownView> =>
  new Map(view.shown.map((one) => [one.index, one]))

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

type Change = Stream.Success<Events> | boolean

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

export const follow = (
  engine: EngineClient,
  session: SessionId,
  opened: DocumentView,
  settings: SettingsStore,
  publish: (live: Live) => void,
  celebrating: () => void = celebrate,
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
  let generated: ReadonlySet<string> = new Set()
  const rememberGenerated = (views: Iterable<ShownView>) => {
    for (const { index, nextFiles } of views) {
      const id = document.blocks[index]?.id
      if (nextFiles !== undefined && id !== undefined && !generated.has(id))
        generated = new Set(generated).add(id)
    }
  }
  let held: ReloadHeld | undefined
  let reloadsOnSave: true | undefined
  let runbookOnDisk: RunbookOnDisk | undefined
  let unwatched: Unwatched | undefined
  let notSaved: NotSaved | undefined
  let ticks: ReadonlyMap<TickKey, boolean> = new Map()
  let name: string | undefined
  let openedAs: Opened | undefined
  const take = (view: SessionView) => {
    shown = shownOf(view)
    trust = view.trust
    held = view.reloadHeld
    reloadsOnSave = view.reloadsOnSave
    runbookOnDisk = view.runbookOnDisk
    unwatched = view.unwatched
    notSaved = view.notSaved
    ticks = new Map(
      Object.entries(view.ticks ?? {}).map(([tick, ticked]) => [toTick(tick), ticked]),
    )
    name = view.name
  }
  const show = (ended?: string) =>
    publish({
      blocks: new Map(blocks),
      document,
      instructionMode,
      shown,
      ...(generated.size === 0 ? {} : { generated }),
      ...(trust === undefined ? {} : { trust }),
      ...(held === undefined ? {} : { reloadHeld: held }),
      ...(reloadsOnSave === undefined ? {} : { reloadsOnSave }),
      ...(runbookOnDisk === undefined ? {} : { runbookOnDisk }),
      ...(unwatched === undefined ? {} : { unwatched }),
      ...(notSaved === undefined ? {} : { notSaved }),
      ...(ticks.size === 0 ? {} : { ticks }),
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
    let finished = view.finished !== undefined || view.resumed?.finishedAt !== undefined
    document = yield* engine.GetDocument({ session })
    rememberGenerated(view.shown)
    yield* read(withLifecycle(view))
    const events = yield* Queue.bounded<Stream.Success<Events>, Stream.Error<Events> | Cause.Done>(
      EVENTS_AHEAD,
    )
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
    const modes = yield* Queue.sliding<boolean>(1)
    yield* offerInstructionModes(settings, instructionMode, modes)
    show()
    let closed = false
    let next = view.sequence === undefined ? 0 : view.sequence + 1
    const changes: Stream.Stream<Change, Stream.Error<Events>> = Stream.merge(
      Stream.fromQueue(events),
      Stream.fromQueue(modes),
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
          onDisk: undefined,
          unwatched: undefined,
          notSaved: undefined,
          ticks: [],
          name: undefined,
          finished: false,
          closed: false,
        }
        for (const change of batch)
          if (typeof change === "boolean") stale.instructionMode = change
          else if (change.sequence >= next) {
            if (change.sequence !== next) stale.session = true
            next = change.sequence + 1
            mark(change.event, stale, approvalFor)
          }
        const mode = stale.instructionMode ?? instructionMode
        if (stale.session) {
          const now = yield* engine.GetSession({ session })
          if (now.sequence !== undefined) next = now.sequence + 1
          document = yield* engine.GetDocument({ session })
          blocks.clear()
          take(now)
          rememberGenerated(now.shown)
          stale.finished ||= now.finished !== undefined
          yield* read(withLifecycle(now))
        } else {
          rememberGenerated(stale.shown)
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
          if (mode && (stale.readers || !instructionMode))
            for (const [, known] of blocks)
              if (instructionOf(known) !== undefined) stale.blocks.add(known.block)
          yield* read(stale.blocks)
          trust = stale.trust ?? trust
          if (stale.held !== undefined) held = stale.held.now
          if (stale.onDisk !== undefined) runbookOnDisk = stale.onDisk.now
          unwatched = stale.unwatched ?? unwatched
          if (stale.notSaved !== undefined) notSaved = stale.notSaved.now
          name = stale.name ?? name
          if (stale.ticks.length > 0) ticks = new Map([...ticks, ...stale.ticks])
        }
        instructionMode = mode
        closed ||= stale.closed
        show(closed ? CLOSED : undefined)
        if (stale.finished && !finished) {
          finished = true
          yield* Effect.ignoreCause(Effect.sync(celebrating))
        }
      }),
    )
    if (!closed) show(CLOSED)
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      UnknownSession: () => Effect.sync(() => show(CLOSED)),
      UnknownSequence: (error) =>
        Effect.sync(() =>
          show(STOPPED.failedBecause(`The session's log has no event ${error.after}.`)),
        ),
      Forbidden: (error) => Effect.sync(() => show(STOPPED.refused(error.command))),
      RpcClientError: (error) => Effect.sync(() => show(STOPPED.unanswered(error))),
    }),
    catchUnlessInterrupted((cause) => Effect.sync(() => show(STOPPED.failed(cause)))),
  )
}

export type LiveStore = Store<Live>

export const makeLiveStore = (): LiveStore & { readonly set: (live: Live) => void } =>
  makeStore<Live>({ blocks: new Map() })
