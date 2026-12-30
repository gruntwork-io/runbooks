import { Deferred, Effect, Fiber, type Schema, Semaphore } from "effect"
import { createContext, useContext, useEffect, useSyncExternalStore } from "react"
import type { Hidden, ViewRequest } from "@runbooks/blocks/viewMap"
import type { LookedUp } from "@runbooks/ui/lookup"
import type {
  ActResult,
  Approval,
  ApprovalId,
  BlockView,
  CancelResult,
  ResetResult,
  StopRefusal,
  DocumentBlock,
  DocumentView,
  EditedFiles,
  EngineClient,
  EnterOutputsResult,
  KeepResult,
  NextFilesState,
  NotSaved,
  Refusal,
  ReloadHeld,
  RunbookOnDisk,
  ResolveResult,
  RunResult,
  SessionId,
  Settings,
  SetValuesResult,
  ShownView,
  TickKey,
  TrustState,
  Unwatched,
} from "@runbooks/core/protocol"
import {
  approvalOf,
  fieldLabel,
  ifClass,
  LIMITS,
  markedOneLine,
  SubmitName,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { askToHide, hiddenKeysIn, makeNotKeptStore, type NotKeptStore } from "./hidden.ts"
import { follow, type LiveStore, makeLiveStore } from "./live.ts"
import { type OpeningState, type OpeningStore, SETTLED } from "./opening.ts"
import {
  makeNextFilesStore,
  NO_NEXT_FILES,
  type NextFilesShown,
  type NextFilesStore,
} from "./nextFiles.ts"
import { lookUp } from "./lookup.ts"
import { makePressed, NOTHING_PRESSED, type PressedStore } from "./pressed.ts"
import { type PathBrowse, type Picked, pickPath } from "./pickPath.ts"
import { type Previewed, previewMarkdown } from "./previewMarkdown.ts"
import { sendAppCommand } from "./system/commands.ts"
import { listBasis, suggest, type SuggestAsk, type Suggested } from "./suggest.ts"
import { askToReload, makeReloadingStore, type Reloading, type ReloadingStore } from "./reload.ts"
import {
  makeScriptFilesStore,
  NO_SCRIPT_FILES,
  type ScriptFilesShown,
  type ScriptFilesStore,
} from "./scriptFiles.ts"
import {
  makeSessionFolderStore,
  NO_SESSION_FOLDER,
  readSessionFolder,
  type SessionFolderStore,
} from "./sessionFolder.ts"
import {
  askToChange,
  followSettings,
  instructionModeOf,
  makeSettingsStore,
  type SettingsStore,
} from "./settings.ts"
import {
  askToForgetTrust,
  askToTrust,
  changeOver,
  makeTrustingStore,
  type Trusting,
  type TrustingStore,
} from "./trust.ts"
import { waitedFor } from "./waitingWords.ts"

/** A line for each value that wasn't entered, by field name. */
export type Refused = Readonly<Record<string, string>>

export interface Entered {
  /** A request that wasn't answered. */
  readonly said: string | undefined
  readonly refused: Refused
  readonly sequence: SetValuesResult["sequence"]
}

/** What says an entry wasn't taken whole, or nothing. */
export const lineOfEntry = (entered: Entered): string | undefined => {
  if (entered.said !== undefined) return entered.said
  const lines = Object.values(entered.refused)
  return lines.length === 0 ? undefined : lines.join(" ")
}

type EnteredValues = Extract<ViewRequest, { readonly _tag: "SetValues" }>["values"]

export type Asking =
  | Exclude<ViewRequest, { readonly _tag: "RunBlock" }>
  | (Extract<ViewRequest, { readonly _tag: "RunBlock" }> & { readonly values?: EnteredValues })

/** What a view asks the engine, but for values alone, which are entered. */
type Command = Exclude<Asking, { readonly _tag: "SetValues" }>

export interface Following {
  readonly live: LiveStore
  readonly settings: SettingsStore
  readonly trusting: TrustingStore
  readonly reloading: ReloadingStore
  readonly scriptFiles: ScriptFilesStore
  readonly nextFiles: NextFilesStore
  readonly notKept: NotKeptStore
  readonly sessionFolder: SessionFolderStore
  readonly pressed: PressedStore
  readonly act: (
    block: BlockView["block"],
    request: Asking,
    rejected?: (lines: Refused) => void,
  ) => Effect.Effect<string | undefined>
  readonly enter: (
    block: BlockView["block"],
    values: Extract<ViewRequest, { readonly _tag: "SetValues" }>["values"],
    parts?: Extract<ViewRequest, { readonly _tag: "SetValues" }>["parts"],
  ) => Effect.Effect<Entered>
  readonly enterOutput: (
    block: BlockView["block"],
    output: { readonly block: BlockView["block"]; readonly key: string },
    value: string | null,
  ) => Effect.Effect<string | undefined>
  readonly markDone: (block: BlockView["block"], done: boolean) => Effect.Effect<string | undefined>
  readonly tick: (tick: TickKey, ticked: boolean) => Effect.Effect<void>
  readonly resolve: (
    block: BlockView["block"],
    approval: ApprovalId,
    approve: boolean,
    stopped?: (line: string | undefined) => void,
  ) => Effect.Effect<string | undefined>
  readonly trust: (remember: boolean) => Effect.Effect<void>
  readonly forgetTrust: () => Effect.Effect<void>
  readonly reload: (block: BlockView["block"], hash: Reloading["hash"]) => Effect.Effect<void>
  readonly reloadRunbook: () => void
  readonly hide: (key: string) => Effect.Effect<void>
  readonly keepWidth: (width: Settings["runbookWidth"]) => Effect.Effect<void>
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<Picked>
  readonly previewMarkdown: (text: string) => Effect.Effect<Previewed>
  readonly lookup: (block: BlockView["block"], request: Schema.Json) => Effect.Effect<LookedUp>
  readonly suggest: (block: BlockView["block"], ask: SuggestAsk) => Effect.Effect<Suggested>
}

export const FollowingContext = createContext<Following>({
  live: makeLiveStore(),
  settings: makeSettingsStore(undefined),
  trusting: makeTrustingStore(),
  reloading: makeReloadingStore(),
  scriptFiles: NO_SCRIPT_FILES,
  nextFiles: NO_NEXT_FILES,
  notKept: makeNotKeptStore(),
  sessionFolder: NO_SESSION_FOLDER,
  pressed: NOTHING_PRESSED,
  act: () => Effect.succeed(undefined),
  enter: () => Effect.succeed({ said: undefined, refused: {}, sequence: undefined }),
  enterOutput: () => Effect.succeed(undefined),
  markDone: () => Effect.succeed(undefined),
  tick: () => Effect.void,
  resolve: () => Effect.succeed(undefined),
  trust: () => Effect.void,
  forgetTrust: () => Effect.void,
  reload: () => Effect.void,
  reloadRunbook: () => {},
  hide: () => Effect.void,
  keepWidth: () => Effect.void,
  pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
  previewMarkdown: () =>
    Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers this window." }),
  lookup: () =>
    Effect.succeed({ _tag: "Failed", said: "No engine answers this window's lookups." }),
  suggest: () => Effect.succeed({ _tag: "NotOffered" }),
})

export const OpeningContext = createContext<OpeningStore>(SETTLED)

export function useOpening(): OpeningState {
  const opening = useContext(OpeningContext)
  return useSyncExternalStore(opening.subscribe, opening.get, opening.get)
}

export function useBlockView(block: string | undefined): BlockView | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => (block === undefined ? undefined : live.get().blocks.get(block))
  return useSyncExternalStore(live.subscribe, select, select)
}

type FormPlace = { readonly id?: BlockView["block"] | undefined; readonly nestedIn?: number }

/** The step whose press holds a block's form: the block, or the one its form is written in. */
const stepOf = (live: LiveStore, { id, nestedIn }: FormPlace) =>
  nestedIn === undefined ? id : live.get().document?.blocks[nestedIn]?.id

export function formLocked(
  { live, pressed }: Pick<Following, "live" | "pressed">,
  place: FormPlace,
): boolean {
  const step = stepOf(live, place)
  // A press that isn't answered yet is all the engine can't know.
  if (step !== undefined && pressed.get().has(step)) return true
  const view = place.id === undefined ? undefined : live.get().blocks.get(place.id)
  const form = ifClass(view, "task") ?? ifClass(view, "form")
  return form?.fields !== undefined && !form.actions.includes("setValues")
}

export function useFormLocked(place: FormPlace): boolean {
  const following = useContext(FollowingContext)
  const subscribe = (listener: () => void) => {
    const stops = [following.live, following.pressed].map((store) => store.subscribe(listener))
    return () => {
      for (const stop of stops) stop()
    }
  }
  const select = () => formLocked(following, place)
  return useSyncExternalStore(subscribe, select, select)
}

/** How many of this window's presses on the step of a block's form aren't let go yet. */
export function usePresses(place: FormPlace): number {
  const { live, pressed } = useContext(FollowingContext)
  const select = () => {
    const step = stepOf(live, place)
    return step === undefined ? 0 : (pressed.get().get(step) ?? 0)
  }
  return useSyncExternalStore(pressed.subscribe, select, select)
}

export function useHeldRun(
  block: BlockView["block"] | undefined,
): ReadonlyArray<BlockView["block"]> | undefined {
  const { held } = useContext(FollowingContext).pressed
  const select = () => (block === undefined ? undefined : held.get().get(block))
  return useSyncExternalStore(held.subscribe, select, select)
}

export function useBlockViews(): ReadonlyMap<string, BlockView> {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().blocks
  return useSyncExternalStore(live.subscribe, select, select)
}

/** Empty for a closed list, which then costs nothing. */
export function useListBasis(open: boolean, field: string, signIn: string): string {
  const { live } = useContext(FollowingContext)
  const select = () => (open ? listBasis(live.get().blocks, field, signIn) : "")
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useInstructionMode(): boolean {
  const { live, settings } = useContext(FollowingContext)
  const selectRead = () => live.get().instructionMode
  const read = useSyncExternalStore(live.subscribe, selectRead, selectRead)
  const selectSetting = () => instructionModeOf(settings)
  const setting = useSyncExternalStore(settings.subscribe, selectSetting, selectSetting)
  return read ?? setting
}

export function useEditedFiles(): EditedFiles {
  const { settings } = useContext(FollowingContext)
  const select = () => settings.get()?.editedFiles ?? "template"
  return useSyncExternalStore(settings.subscribe, select, select)
}

export function useShown(index: number): ShownView | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().shown?.get(index)
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useShownViews(): ReadonlyMap<number, ShownView> | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().shown
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useTicks(): ReadonlyMap<TickKey, boolean> | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().ticks
  return useSyncExternalStore(live.subscribe, select, select)
}

export const NO_TICKS: ReadonlyMap<TickKey, boolean> = new Map()

export function useTicking(): {
  readonly ticks: ReadonlyMap<TickKey, boolean>
  readonly onTick: (tick: TickKey, ticked: boolean) => void
} {
  const { tick } = useContext(FollowingContext)
  return {
    ticks: useTicks() ?? NO_TICKS,
    onTick: (key, ticked) => Effect.runFork(tick(key, ticked)),
  }
}

export function useDocument(): DocumentView | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().document
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useReloadHeld(): ReloadHeld | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().reloadHeld
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useReloadsOnSave(): boolean {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().reloadsOnSave === true
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useRunbookOnDisk(): RunbookOnDisk | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().runbookOnDisk
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useUnwatched(): Unwatched | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().unwatched
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useNotSaved(): NotSaved | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().notSaved
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useEnded(): string | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().ended
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useTrust(): TrustState | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().trust
  return useSyncExternalStore(live.subscribe, select, select)
}

export function useTrusting(): Trusting {
  const { trusting } = useContext(FollowingContext)
  return useSyncExternalStore(trusting.subscribe, trusting.get, trusting.get)
}

export function useReloading(block: BlockView["block"]): Reloading | undefined {
  const { reloading } = useContext(FollowingContext)
  const select = () => reloading.get().get(block)
  return useSyncExternalStore(reloading.subscribe, select, select)
}

export function useHidden(runbook: string): Hidden {
  const { settings, hide, notKept } = useContext(FollowingContext)
  const select = () => settings.get()?.hiddenInRunbooks
  const hidden = useSyncExternalStore(settings.subscribe, select, select)
  const why = useSyncExternalStore(notKept.subscribe, notKept.get, notKept.get)
  const keys = hiddenKeysIn(hidden ?? [], runbook)
  return {
    has: (key) => keys.includes(key),
    hide: (key) => {
      Effect.runFork(hide(key))
    },
    notKept: (key) => why.get(key),
  }
}

export function useSessionFolder(): string | undefined {
  const { sessionFolder } = useContext(FollowingContext)
  return useSyncExternalStore(sessionFolder.subscribe, sessionFolder.get, sessionFolder.get)
}

export function useScriptFiles(block: BlockView["block"]): ScriptFilesShown | undefined {
  const { scriptFiles } = useContext(FollowingContext)
  const select = () => scriptFiles.get(block)
  return useSyncExternalStore(scriptFiles.subscribe, select, select)
}

export function useNextFiles(
  block: BlockView["block"] | undefined,
  state: NextFilesState | undefined,
): NextFilesShown | undefined {
  const { nextFiles } = useContext(FollowingContext)
  const version = state?._tag === "Rendered" ? state.version : undefined
  useEffect(
    () =>
      block === undefined || version === undefined ? undefined : nextFiles.open(block, version),
    [block, version, nextFiles],
  )
  const select = () =>
    block === undefined || version === undefined ? undefined : nextFiles.get(block, version)
  return useSyncExternalStore(nextFiles.subscribe, select, select)
}

export function followingOf(
  engine: EngineClient,
  session: SessionId,
  opened: { readonly document: DocumentView; readonly settings: Settings },
): Following & { readonly start: () => () => void } {
  const live = makeLiveStore()
  const settingsNow = makeSettingsStore(opened.settings)
  const trusting = makeTrustingStore()
  const reloading = makeReloadingStore()
  const scriptFiles = makeScriptFilesStore(engine, session, live)
  const nextFiles = makeNextFilesStore(engine, session)
  const notKept = makeNotKeptStore()
  const sessionFolder = makeSessionFolderStore()
  const pressed = makePressed(engine, session, live)
  const inOrder = makeRequestOrder(pressed.held)
  const blocksNow = () => (live.get().document ?? opened.document).blocks
  const classOf = (block: BlockId) => blocksNow().find(({ id }) => id === block)?.class
  const enter: Following["enter"] = (block, values, parts) => {
    const long = valuesTooLong(values, parts)
    return long === undefined
      ? inOrder(block, "entry", () => enterValues(engine, session, block, values, parts))
      : Effect.succeed({ said: long, refused: {}, sequence: undefined })
  }
  const hidesInTurn = Semaphore.makeUnsafe(1)
  const widthsInTurn = Semaphore.makeUnsafe(1)
  return {
    live,
    settings: settingsNow,
    trusting,
    reloading,
    scriptFiles,
    nextFiles,
    notKept,
    sessionFolder,
    pressed,
    act: (block, request, rejected) => {
      if (request._tag === "SetValues")
        return Effect.map(enter(block, request.values, request.parts), lineOfEntry)
      const values = request._tag === "RunBlock" ? request.values : undefined
      const long = values === undefined ? undefined : tooLongToEnter(values)
      if (long !== undefined) return Effect.succeed(long)
      const kind = kindOf(request, classOf(block))
      const sent = inOrder(
        block,
        kind,
        (order) =>
          ask(
            engine,
            session,
            block,
            request,
            kind === "submit" ? "submit" : "run",
            order,
            blocksNow,
            rejected,
          ),
        kind === "run" || kind === "submit" ? (line) => line : undefined,
        values !== undefined,
      )
      const runs =
        (request._tag === "RunBlock" && kind !== "submit") || request._tag === "AcceptNextFiles"
      return runs ? pressed.during(block, sent) : sent
    },
    enter,
    enterOutput: (block, output, value) => {
      const outputs = [{ ...output, value }]
      const long = tooLongToEnter(outputs)
      return long === undefined
        ? inOrder(block, "entry", () =>
            answered(
              Effect.map(engine.EnterOutputs({ session, block, outputs }), enteredOutputs),
              block,
              (said) => said,
            ),
          )
        : Effect.succeed(long)
    },
    markDone: (block, done) =>
      inOrder(block, "entry", () =>
        answered(
          Effect.as(engine.MarkDone({ session, block, done }), undefined),
          block,
          (said) => said,
        ),
      ),
    tick: (tick, ticked) =>
      inOrder(undefined, "entry", () => Effect.ignore(engine.TickItem({ session, tick, ticked }))),
    resolve: (block, approval, approve, stopped) => {
      const tellStopped = (line: string | undefined) => {
        stopped?.(line)
        return undefined
      }
      const resolving = (order: Order) =>
        answered(
          Effect.flatMap(
            engine.ResolveApproval({ session, approval, approve, ...followsOf(order) }),
            (result) =>
              result === undefined
                ? Effect.succeed(undefined)
                : Effect.map(
                    saying(result, order, "run", () => refused(result.reason, "run", blocksNow())),
                    tellStopped,
                  ),
          ),
          block,
          (said) => said,
        )
      if (!approve) return resolving(UNORDERED)
      const action = approvalOf(live.get().blocks.get(block))?.action
      const kind = approvalKindOf(action)
      const sent = inOrder(block, kind, resolving, kind === "run" ? tellStopped : undefined)
      return action === "run" ? pressed.during(block, sent) : sent
    },
    trust: (remember) =>
      Effect.suspend(() => {
        const { document } = live.get()
        const before = trusting.get()
        if (document === undefined || before.asking === true) return Effect.void
        const asked = {
          shown: document.hash,
          hash: changeOver(before, document)?.hash ?? document.hash,
          remember,
        }
        trusting.set({ ...(before.changed && { changed: before.changed }), asking: true })
        return Effect.flatMap(askToTrust(engine, session, asked, before), (next) =>
          Effect.sync(() => trusting.set(next)),
        )
      }),
    forgetTrust: () => askToForgetTrust(engine, session),
    reload: (block, hash) =>
      Effect.suspend(() => {
        const drawn = live.get().document
        reloading.set(block, { hash, drawn, answer: { _tag: "Asking" } })
        return Effect.flatMap(askToReload(engine, session, block, hash), (answer) =>
          Effect.sync(() => reloading.set(block, { hash, drawn, answer })),
        )
      }),
    reloadRunbook: () => sendAppCommand(engine, "reloadRunbook"),
    hide: (key) =>
      hidesInTurn.withPermit(
        Effect.flatMap(askToHide(engine, settingsNow, session, key), (why) =>
          Effect.sync(() => notKept.keep(key, why)),
        ),
      ),
    keepWidth: (width) =>
      widthsInTurn.withPermit(askToChange(engine, settingsNow, { runbookWidth: width })),
    pickPath: (browse) => pickPath(engine, session, browse),
    previewMarkdown: (text) => previewMarkdown(engine, text),
    lookup: (block, request) => lookUp(engine, session, block, request),
    // A list may be read under a value that is still on its way to the engine.
    suggest: (block, request) =>
      inOrder(block, "list", () => suggest(engine, session, block, request)),
    start: () => {
      const stopReading = scriptFiles.start()
      const fiber = Effect.runFork(
        Effect.all(
          [
            follow(engine, session, opened.document, settingsNow, live.set),
            followSettings(engine, settingsNow.set),
            readSessionFolder(engine, session, sessionFolder.set),
          ],
          {
            concurrency: "unbounded",
            discard: true,
          },
        ),
      )
      return () => {
        fiber.interruptUnsafe()
        stopReading()
        nextFiles.stop()
      }
    },
  }
}

type BlockId = BlockView["block"]

type RequestKind = "entry" | "submit" | "run" | "signIn" | "cancel" | "reset" | "keep" | "list"

function runKindOf(blockClass: DocumentBlock["class"] | undefined): RequestKind {
  switch (blockClass) {
    case "form":
      return "submit"
    case "display":
    case "task":
    case "credential":
    case undefined:
      return "run"
  }
}

function kindOf(request: Command, of: DocumentBlock["class"] | undefined): RequestKind {
  switch (request._tag) {
    case "RunBlock":
      return runKindOf(of)
    case "CancelBlock":
      return "cancel"
    case "ResetBlock":
      return "reset"
    case "AcceptNextFiles":
      return "run"
    case "ActOnCredential":
      return "signIn"
    case "KeepNextFiles":
      return "keep"
    default: {
      const unhandled: never = request
      throw new Error(`The window can't order ${JSON.stringify(unhandled)}.`)
    }
  }
}

function approvalKindOf(action: Approval["action"] | undefined): RequestKind {
  switch (action) {
    case "run":
    case undefined:
      return "run"
    case "cancel":
      return "cancel"
    case "reset":
      return "reset"
    case "Confirm":
    case "SignIn":
    case "ChooseTarget":
    case "ChangeTarget":
    case "Switch":
    case "SignInTo":
    case "SignOut":
      return "signIn"
  }
}

function waitOf(
  before: RequestKind,
  later: RequestKind,
  same: boolean,
): "sent" | "answered" | undefined {
  const runs = later === "run" || later === "submit"
  switch (before) {
    case "entry":
      if (runs) return "sent"
      if (later === "cancel" || later === "reset") return same ? "sent" : undefined
      if (later === "entry") return same ? "answered" : undefined
      return "answered"
    case "submit":
      if (same || runs || later === "entry") return "sent"
      return later === "cancel" || later === "reset" ? undefined : "answered"
    case "run":
      return same || later === "entry" || later === "signIn" ? "sent" : undefined
    case "signIn":
      return same || later === "entry" || runs ? "sent" : undefined
    case "cancel":
    case "reset":
    case "keep":
      return same ? "sent" : undefined
    case "list":
      return undefined
    default: {
      const unhandled: never = before
      throw new Error(`The window can't order what follows ${String(unhandled)}.`)
    }
  }
}

const stricter = (one: ReturnType<typeof waitOf>, other: ReturnType<typeof waitOf>) =>
  one === "answered" || other === undefined ? one : other

interface OpenRequest {
  readonly block: BlockId | undefined
  readonly kind: RequestKind
  readonly name: SubmitName | undefined
  readonly sent: Deferred.Deferred<void>
  readonly answered: Deferred.Deferred<void>
  line: string | undefined
  drop: ((line: string | undefined) => void) | undefined
}

interface Followed {
  readonly form: BlockId
  readonly submit: SubmitName
  readonly line: Effect.Effect<string | undefined>
}

interface Order {
  readonly name: SubmitName | undefined
  readonly follows: ReadonlyArray<Followed>
  readonly dropped: boolean
}

const UNORDERED: Order = { name: undefined, follows: [], dropped: false }

const followedOf = (
  open: ReadonlySet<OpenRequest>,
  block: BlockId | undefined,
): ReadonlyArray<Followed> => {
  const last = new Map<BlockId, Followed>()
  for (const before of open) {
    const { block: form, name } = before
    if (form === undefined || form === block || name === undefined) continue
    last.set(form, {
      form,
      submit: name,
      line: Effect.map(Deferred.await(before.answered), () => before.line),
    })
  }
  return Array.from(last.values())
}

/** The engine takes requests in the order they arrive. A run's answer can be 45 seconds away. */
function makeRequestOrder(held: ReturnType<typeof makePressed>["held"]) {
  const open = new Set<OpenRequest>()
  const drop = (block: BlockId | undefined, line: string | undefined) => {
    let dropped = false
    for (const before of open) {
      if (before.block !== block || before.drop === undefined) continue
      before.drop(line)
      open.delete(before)
      dropped = true
    }
    return dropped
  }
  return <A, E>(
    block: BlockId | undefined,
    kind: RequestKind,
    request: (order: Order) => Effect.Effect<A, E>,
    dropped?: (line: string | undefined) => A,
    enters = false,
  ): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const runs = kind === "run" || kind === "submit"
      const droppedHeld =
        (kind === "cancel" || kind === "reset") &&
        drop(block, kind === "cancel" ? STOPPED_LINE : undefined)
      const waits: Array<Deferred.Deferred<void>> = []
      const signIns = new Set<BlockId>()
      for (const before of open) {
        const same = before.block === block
        const asKind = waitOf(before.kind, kind, same)
        const until = enters ? stricter(waitOf(before.kind, "entry", same), asKind) : asKind
        if (until === undefined || Deferred.isDoneUnsafe(before[until])) continue
        waits.push(before[until])
        if (before.kind === "signIn" && before.block !== undefined) signIns.add(before.block)
      }
      const order: Order = {
        name: kind === "submit" ? SubmitName.make(crypto.randomUUID()) : undefined,
        follows: runs ? followedOf(open, block) : [],
        dropped: droppedHeld,
      }
      const mine: OpenRequest = {
        block,
        kind,
        name: order.name,
        sent: Deferred.makeUnsafe(),
        answered: Deferred.makeUnsafe(),
        line: undefined,
        drop: undefined,
      }
      open.add(mine)
      const holding =
        kind === "run" && block !== undefined && dropped !== undefined && signIns.size > 0
          ? { block, signIns: Array.from(signIns) }
          : undefined
      if (holding) held.hold(holding.block, holding.signIns)
      const cut = Deferred.makeUnsafe<void>()
      let kept: { readonly answer: A } | undefined
      let going = false
      if (dropped !== undefined && waits.length > 0)
        mine.drop = (line) => {
          kept = { answer: dropped(line) }
          if (holding) held.release(holding.block, holding.signIns)
          Deferred.doneUnsafe(cut, Effect.void)
        }
      const waited = Effect.forEach(waits, (wait) => Deferred.await(wait), { discard: true })
      const go = Effect.suspend(() => {
        if (kept !== undefined) return Effect.succeed(kept.answer)
        going = true
        mine.drop = undefined
        return Effect.forkChild(request(order), { startImmediately: true }).pipe(
          Effect.tap(() => Deferred.succeed(mine.sent, undefined)),
          Effect.flatMap(Fiber.join),
        )
      })
      return (
        mine.drop === undefined ? waited : Effect.raceFirst(waited, Deferred.await(cut))
      ).pipe(
        Effect.andThen(go),
        Effect.tap((answer) =>
          Effect.sync(() => {
            if (typeof answer === "string") mine.line = answer
          }),
        ),
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            open.delete(mine)
            if (holding) {
              if (going && exit._tag === "Success")
                held.releaseOnceShown(holding.block, holding.signIns)
              else held.release(holding.block, holding.signIns)
            }
            return Effect.andThen(
              Deferred.succeed(mine.sent, undefined),
              Deferred.succeed(mine.answered, undefined),
            )
          }),
        ),
      )
    })
}

const followsOf = ({ follows }: Order) =>
  follows.length === 0 ? {} : { follows: follows.map(({ form, submit }) => ({ form, submit })) }

type Subject = "run" | "submit"

const DIDNT: Record<Subject, string> = { run: "It didn't run", submit: "It wasn't submitted" }

const unsubmittedIn = (reason: Refusal, follows: ReadonlyArray<Followed>) => {
  if (reason._tag !== "Blocked") return []
  const forms = reason.by.flatMap((blocker) =>
    blocker._tag === "WaitingFor" && blocker.capability === "values"
      ? follows.filter(({ form }) => form === blocker.block)
      : [],
  )
  return forms.length === reason.by.length ? forms : []
}

const unsubmittedLine = (forms: ReadonlyArray<Followed>, subject: Subject) => {
  const many = forms.length > 1
  const named = forms.map(({ form }) => markedOneLine(form)).join(", ")
  const why = many ? "The forms say why." : "The form says why."
  return `${DIDNT[subject]}: ${named} ${many ? "weren't" : "wasn't"} submitted. ${why} Submit ${many ? "them" : "it"}, then try again.`
}

const saying = (
  result: RunResult | NonNullable<ResolveResult>,
  { follows }: Order,
  subject: Subject,
  otherwise: () => string | undefined,
): Effect.Effect<string | undefined> => {
  const forms = result._tag === "Refused" ? unsubmittedIn(result.reason, follows) : []
  if (forms.length === 0) return Effect.sync(otherwise)
  return Effect.map(
    Effect.forEach(forms, ({ line }) => line),
    (lines) => {
      const unsent = forms.filter((_, at) => lines[at] !== undefined)
      return unsent.length > 0 ? unsubmittedLine(unsent, subject) : otherwise()
    },
  )
}

const ask = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
  request: Command,
  subject: Subject,
  order: Order,
  blocks: () => ReadonlyArray<DocumentBlock>,
  rejected?: (lines: Refused) => void,
): Effect.Effect<string | undefined> => {
  const asked = (() => {
    switch (request._tag) {
      case "RunBlock": {
        const reply = request.answer
        return Effect.flatMap(
          engine.RunBlock({
            session,
            block,
            ...(order.name === undefined ? {} : { submit: order.name }),
            ...followsOf(order),
            ...(request.values === undefined ? {} : { values: request.values }),
            ...(reply === undefined
              ? {}
              : { answer: { choice: reply.choice, subject: reply.subject } }),
            ...(request.nextRunVersion === undefined
              ? {}
              : { nextRunVersion: request.nextRunVersion }),
            ...(request.nextFilesVersion === undefined
              ? {}
              : { nextFilesVersion: request.nextFilesVersion }),
          }),
          (result) =>
            saying(result, order, subject, () => {
              if (result._tag === "Refused" && result.reason._tag === "ValuesRejected")
                rejected?.(linesByField(Object.entries(result.reason.rejected)))
              return ran(result, reply !== undefined, subject, blocks())
            }),
        )
      }
      case "CancelBlock":
        return Effect.map(
          engine.CancelBlock({
            session,
            block,
            ...(request.subject === undefined ? {} : { subject: request.subject }),
          }),
          (result) => (order.dropped && result === "notRunning" ? undefined : cancelled(result)),
        )
      case "ResetBlock":
        return Effect.map(engine.ResetBlock({ session, block }), wasReset)
      case "ActOnCredential":
        return Effect.map(
          engine.ActOnCredential({ session, block, action: request.action }),
          (result) => acted(result, request.action._tag, blocks()),
        )
      case "AcceptNextFiles":
        return Effect.flatMap(
          engine.AcceptNextFiles({
            session,
            block,
            nextFilesVersion: request.nextFilesVersion,
            files: request.files,
            ...followsOf(order),
          }),
          (result) => saying(result, order, subject, () => accepted(result, blocks())),
        )
      case "KeepNextFiles":
        return Effect.map(
          engine.KeepNextFiles({
            session,
            block,
            nextFilesVersion: request.nextFilesVersion,
            files: request.files,
          }),
          (result) => keptFiles(result, blocks()),
        )
      default: {
        const unhandled: never = request
        throw new Error(`The window can't ask the engine for ${JSON.stringify(unhandled)}.`)
      }
    }
  })()
  return answered(asked, block, (said) => said)
}

const enterValues = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
  values: EnteredValues,
  parts: Extract<ViewRequest, { readonly _tag: "SetValues" }>["parts"],
): Effect.Effect<Entered> =>
  answered(
    Effect.map(
      engine.SetValues({ session, block, values, ...(parts === undefined ? {} : { parts }) }),
      (result): Entered => ({
        said: undefined,
        refused: linesByField(Object.entries(result.rejected)),
        sequence: result.sequence,
      }),
    ),
    block,
    (said) => ({ said, refused: {}, sequence: undefined }),
  )

type AskFailure = Effect.Error<
  ReturnType<EngineClient[ViewRequest["_tag"] | "ResolveApproval" | "EnterOutputs" | "MarkDone"]>
>

const SAID = failureLines("")

const answered = <A>(
  asked: Effect.Effect<A, AskFailure>,
  block: BlockId,
  failed: (said: string) => A,
): Effect.Effect<A> =>
  asked.pipe(
    Effect.catchTags({
      UnknownSession: () => Effect.succeed(failed(SAID.closed)),
      UnknownBlock: () => Effect.succeed(failed(SAID.noBlock(block))),
      WrongClass: (error) =>
        Effect.succeed(failed(`The engine doesn't take that for a ${error.class} block.`)),
      Forbidden: (error) => Effect.succeed(failed(SAID.refused(error.command))),
      InstructionModeOn: () => Effect.succeed(failed(SAID.instructionModeOn)),
      UnknownApproval: () =>
        Effect.succeed(
          failed("The engine no longer holds the agent's request: it was answered or withdrawn."),
        ),
      RpcClientError: (error) => Effect.succeed(failed(SAID.unanswered(error))),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(failed(SAID.failed(cause)))),
  )

function ran(
  result: RunResult,
  naming: boolean,
  subject: Subject,
  blocks: ReadonlyArray<DocumentBlock>,
): string | undefined {
  switch (result._tag) {
    case "Started":
    case "Submitted":
      return undefined
    case "AwaitingApproval":
      return "It runs once you approve it."
    case "Refused":
      return refused(result.reason, subject, blocks)
    case "Asked":
      return naming
        ? "It didn't run: the question you answered had changed or gone by then, so it asks again."
        : undefined
    default: {
      const unhandled: never = result
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

export const STOPPED_LINE = "It didn't run: it was stopped before it started."

const named = (field: string): string => markedOneLine(fieldLabel(field))

function refused(
  reason: Refusal,
  subject: Subject,
  blocks: ReadonlyArray<DocumentBlock>,
): string | undefined {
  switch (reason._tag) {
    case "Blocked":
      return `${DIDNT[subject]}: ${waitedFor(reason.by, blocks)}`
    case "NeedsInput":
      return `It didn't run: it needs ${reason.fields.map(named).join(", ")}.`
    case "NeedsReview":
      return `It didn't run: ${reason.unreviewed.map(named).join(", ")} in ${reason.form} are not reviewed.`
    case "AlreadyRunning":
      return "It is already running."
    case "Stopped":
      return reason.action === "cancel" ? STOPPED_LINE : undefined
    case "AlreadyDone":
      return "It is done already: reset it to run it again."
    case "Misconfigured":
      return "Its configuration has errors, so it doesn't run."
    case "Hidden":
      return "It didn't run: it was hidden by then."
    case "NextRunChanged":
      return "It didn't run: what it runs was drawn again before your click reached it. Read it, then run it again."
    case "ValuesRejected":
      return undefined
    case "ValueChanged":
      return `${DIDNT[subject]}: a value it uses changed while it was waiting. Check the values, then try again.`
    case "QuestionGone":
      return "It didn't run: the question it asked doesn't hold any more. Run it again."
    case "QuestionUnchecked":
      return "It didn't run: Runbooks couldn't tell in time whether its question still holds. Answer again."
    case "NotOffered":
      return "It didn't run: its question doesn't offer that answer any more. Run it again."
    case "ReplyOnly":
      return "It didn't run: that answer is taken only as a reply to the question that offers it. Run it again."
    case "NextFilesChanged":
      return "It didn't write anything: a value it reads or a file it writes changed since the changes were shown. Check them in Pending as they are now, then accept again."
    case "OutputChanged":
      return "It didn't write anything: a file it writes changed since it last wrote it."
    case "OpenedByAgent":
      return reason.message
    default: {
      const unhandled: never = reason
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function accepted(result: RunResult, blocks: ReadonlyArray<DocumentBlock>): string | undefined {
  if (result._tag === "Refused" && result.reason._tag === "NotOffered")
    return "It didn't write anything: one of those files isn't among the changes any more. Check them as they are now, then choose again."
  return ran(result, false, "run", blocks)
}

function keptFiles(result: KeepResult, blocks: ReadonlyArray<DocumentBlock>): string | undefined {
  switch (result._tag) {
    case "Kept":
      return undefined
    case "Refused":
      return result.reason._tag === "NextFilesChanged"
        ? "Nothing was kept: a value it reads or a file it writes changed since the changes were shown. Check them as they are now, then choose again."
        : result.reason._tag === "NotOffered"
          ? "Nothing was kept: only a file you changed can be kept."
          : refused(result.reason, "run", blocks)
    default: {
      const unhandled: never = result
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function cancelled(result: CancelResult): string | undefined {
  switch (result) {
    case "cancelled":
      return undefined
    case "notRunning":
      return "It wasn't running, so nothing was cancelled."
    case "notAsked":
      return "It no longer asked that question, so nothing was cancelled."
    default:
      return heldBack(result, "stop")
  }
}

const wasReset = (result: ResetResult): string | undefined =>
  result === "reset" ? undefined : heldBack(result, "reset")

function heldBack(result: Exclude<ResetResult, "reset">, verb: "stop" | "reset"): string {
  switch (result._tag) {
    case "AwaitingApproval":
      return `It ${verb}s once you approve it.`
    case "Refused":
      return `It didn't ${verb}: ${whyHeldBack(result.reason)}`
    default: {
      const unhandled: never = result
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function whyHeldBack(reason: StopRefusal): string {
  switch (reason._tag) {
    case "Hidden":
      return "it was hidden by then."
    case "QuestionOpen":
      return "the question it asks is waiting for your answer."
    case "OpenedByAgent":
      return reason.message
    default: {
      const unhandled: never = reason
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

const linesByField = (rejected: ReadonlyArray<readonly [string, string]>): Refused =>
  Object.fromEntries(rejected.map(([field, why]) => [field, `${markedOneLine(field)}: ${why}`]))

const NOT_SENT =
  "Not entered, because this step is running or about to run. Try again when the run ends."

/** The lines for values the window didn't send, as its form is locked. */
export const notSent = (names: ReadonlyArray<string>): Refused =>
  linesByField(names.map((name) => [name, NOT_SENT]))

const COUNT = new Intl.NumberFormat("en-US")

export const tooLongToEnter = (sent: unknown): string | undefined => {
  const chars = JSON.stringify(sent).length
  return chars > LIMITS.maxValuesChars
    ? `Too long to enter: it comes to ${COUNT.format(chars)} characters as JSON, more than the ${COUNT.format(LIMITS.maxValuesChars)} Runbooks takes at once. A quote or a backslash counts as two.`
    : undefined
}

const valuesTooLong = (values: unknown, parts: unknown): string | undefined =>
  tooLongToEnter(values) ?? (parts === undefined ? undefined : tooLongToEnter(parts))

function enteredOutputs(result: EnterOutputsResult): string | undefined {
  const [first] = result.rejected
  if (first === undefined) return undefined
  switch (first.reason) {
    case "notRead":
      return `It wasn't entered: the block's env no longer reads ${markedOneLine(`${first.block}.${first.key}`)}.`
    case "tooLarge":
      return `It wasn't entered: the values entered in place of this block's outputs would come to more than ${COUNT.format(LIMITS.maxValuesChars)} characters as JSON, where a quote or a backslash counts as two.`
    default: {
      const unhandled: never = first.reason
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

type CredentialActionTag = Extract<
  ViewRequest,
  { readonly _tag: "ActOnCredential" }
>["action"]["_tag"]

function notAllowed(
  { state, signingOut }: Extract<ActResult, { readonly _tag: "NotAllowed" }>,
  action: CredentialActionTag,
): string | undefined {
  if (signingOut === true) return "It didn't do that: it is signing out."
  if (action === "Confirm" && (state === "Confirming" || state === "Ready")) return undefined
  if (state !== "Ready") return `It can't do that while it is ${state}.`
  return action === "ChangeTarget" || action === "ChooseTarget" || action === "Switch"
    ? "It didn't do that: the login changed in the meantime. Check it, then try again."
    : "It didn't do that: it is signed in now."
}

function acted(
  result: ActResult,
  action: CredentialActionTag,
  blocks: ReadonlyArray<DocumentBlock>,
): string | undefined {
  switch (result._tag) {
    case "Accepted":
      return undefined
    case "AwaitingApproval":
      return "It goes ahead once you approve it."
    case "NotAllowed":
      return notAllowed(result, action)
    case "NotOffered":
      return result.message !== undefined
        ? result.message
        : `It doesn't offer ${result.value ?? "no choice"} for its ${result.field}. It offers: ${result.offered.join(", ")}.`
    case "ListingFailed":
      return `It couldn't list the targets at the ${result.level} level: ${result.message}`
    case "InUse":
      return `It can't change this login while ${result.by.join(", ")} ${result.by.length === 1 ? "is" : "are"} running with it. Try again once ${result.by.length === 1 ? "it ends" : "they end"}.`
    case "Refused":
      return result.reason._tag === "Blocked"
        ? "It didn't go ahead: a form it reads is not Submitted yet."
        : refused(result.reason, "run", blocks)
    default: {
      const unhandled: never = result
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}
