/**
 * The session the window follows, as each block's frame and the trust
 * prompt read it: the block's view and the session's trust now
 * (`live.ts`), the settings now (`settings.ts`), what came of asking to
 * trust the session (`trust.ts`) or to reload a block's files
 * (`reload.ts`), the script files of each block whose source view is open
 * (`scriptFiles.ts`), the session's folder, which a value in it is shown
 * from (`sessionFolder.ts`), what each task whose view shows its next files would
 * write on Update (`nextFiles.ts`), and a way to ask the engine to act on a block, enter a
 * form's values, answer what an agent asked of a block, trust the session,
 * reload a block's files, keep a key hidden in a runbook (`hidden.ts`),
 * keep the runbook's width, show the OS's dialog for a form's Browse…
 * (`pickPath.ts`), or preview the markdown a form's field holds
 * (`previewMarkdown.ts`).
 * The app provides it (`app.tsx`).
 * With none, as a page rendered on its own, no block has a view, no trust
 * or setting is read, and nothing is asked.
 */
import { Effect, type Schema, Semaphore } from "effect"
import { createContext, useContext, useEffect, useSyncExternalStore } from "react"
import type { Hidden, ViewRequest } from "@runbooks/blocks/viewMap"
import type { LookedUp } from "@runbooks/ui/lookup"
import type {
  ActResult,
  ApprovalId,
  BlockView,
  CancelResult,
  DocumentView,
  EngineClient,
  EnterOutputsResult,
  NextFilesState,
  NotSaved,
  Refusal,
  ReloadHeld,
  RunResult,
  SessionId,
  Settings,
  SetValuesResult,
  ShownView,
  TrustState,
  Unwatched,
} from "@runbooks/core/protocol"
import { fieldLabel, LIMITS, markedOneLine } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { askToHide, hiddenKeysIn, makeNotKeptStore, type NotKeptStore } from "./hidden.ts"
import { follow, type LiveStore, makeLiveStore } from "./live.ts"
import {
  makeNextFilesStore,
  NO_NEXT_FILES,
  type NextFilesShown,
  type NextFilesStore,
} from "./nextFiles.ts"
import { lookUp } from "./lookup.ts"
import { type PathBrowse, type Picked, pickPath } from "./pickPath.ts"
import { type Previewed, previewMarkdown } from "./previewMarkdown.ts"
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

/** What came of entering values in a block's form. */
export interface Entered {
  /** What to tell the person about the answer, if anything. */
  readonly said: string | undefined
  /**
   * The last event the engine had logged once it entered them
   * (`SetValuesResult.sequence`). Absent when it did not answer, or had
   * logged none.
   */
  readonly sequence: SetValuesResult["sequence"]
}

export interface Following {
  readonly live: LiveStore
  readonly settings: SettingsStore
  /** What came of the last ask to trust the session. */
  readonly trusting: TrustingStore
  /** What came of the last ask to reload each block's files. */
  readonly reloading: ReloadingStore
  /** The script files of each block whose source view is open, which a view opens. */
  readonly scriptFiles: ScriptFilesStore
  /** What each task whose view shows its next files would write on Update, which a view opens. */
  readonly nextFiles: NextFilesStore
  /** Why each key's hide was not kept, by key (`hidden.ts`). */
  readonly notKept: NotKeptStore
  /** The session's folder, once the window has read it, which a value in it is shown from. */
  readonly sessionFolder: SessionFolderStore
  /**
   * Asks the engine for `request` on `block`. It gives what to tell the
   * person about the answer, if anything. Requests go one at a time, in the
   * order asked, each once the engine answered the one before: a Submit
   * goes after the values typed before it, and values in the order typed.
   */
  readonly act: (
    block: BlockView["block"],
    request: ViewRequest,
  ) => Effect.Effect<string | undefined>
  /**
   * Asks the engine to enter `values` in `block`'s form, then `parts` in
   * place of parts of its fields' templates (`SetValues.parts`), in turn
   * with `act`'s requests.
   */
  readonly enter: (
    block: BlockView["block"],
    values: Extract<ViewRequest, { readonly _tag: "SetValues" }>["values"],
    parts?: Extract<ViewRequest, { readonly _tag: "SetValues" }>["parts"],
  ) => Effect.Effect<Entered>
  /**
   * Asks the engine to enter `value` in place of the output `output` that
   * `block`'s env reads, or to read the output again (`null`), in turn
   * with `act`'s requests (`EnterOutputs`): what to tell the person when
   * it did not.
   */
  readonly enterOutput: (
    block: BlockView["block"],
    output: { readonly block: BlockView["block"]; readonly key: string },
    value: string | null,
  ) => Effect.Effect<string | undefined>
  /**
   * Asks the engine to mark `block` done, as the person, or to take the
   * mark off (`MarkDone`), in turn with `act`'s requests: what to tell the
   * person when it did not.
   */
  readonly markDone: (block: BlockView["block"], done: boolean) => Effect.Effect<string | undefined>
  /**
   * Answers, as the person, `approval`: what an agent asked of `block`,
   * which waits for them (`BlockView.approval`). Approving starts what the
   * agent asked; denying starts nothing. It goes in turn with `act`'s
   * requests, and gives what to tell the person about the answer, if
   * anything.
   */
  readonly resolve: (
    block: BlockView["block"],
    approval: ApprovalId,
    approve: boolean,
  ) => Effect.Effect<string | undefined>
  /**
   * Asks the engine to trust the session for the hash of what the prompt
   * shows: the runbook the page draws (`DocumentView.hash`), or what the
   * engine said the runbook holds now, after it said it changed since the
   * page drew it (`changeOver`); with `remember`, until the runbook
   * changes. It keeps what came of it in `trusting`, and that it is asking
   * until then: a second ask meanwhile sends nothing. Nothing is asked
   * before the session is read.
   */
  readonly trust: (remember: boolean) => Effect.Effect<void>
  /** Asks the engine to forget that the person trusts the runbook until it changes (`askToForgetTrust`). */
  readonly forgetTrust: () => Effect.Effect<void>
  /**
   * Asks the engine, as the person, to reload `block`'s files at `hash`,
   * the hash of the files its notice shows (`FilesOnDisk.hash`). It keeps
   * what came of it in `reloading`, for the files at `hash` on the page
   * drawn now, and keeps that it is asking until the engine answers.
   */
  readonly reload: (block: BlockView["block"], hash: Reloading["hash"]) => Effect.Effect<void>
  /**
   * Asks the engine to keep `key` hidden in the session's runbook
   * (`hidden.ts`), each ask once the one before was answered, and keeps in
   * `notKept` why the engine did not keep it.
   */
  readonly hide: (key: string) => Effect.Effect<void>
  /**
   * Asks the engine to keep `width` as the runbook's width (null: the
   * layout's own), each ask once the one before was answered, so the
   * engine keeps the width asked for last. It keeps the settings the engine
   * answers with in `settings`, and is done once the engine answered.
   */
  readonly keepWidth: (width: Settings["runbookWidth"]) => Effect.Effect<void>
  /**
   * Shows the person the OS's dialog to pick the path a field takes as
   * `browse` says, and gives the text the field gets of it, that they
   * cancelled, or why no path came (`pickPath.ts`).
   */
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<Picked>
  /**
   * Asks the engine for the tree to draw as the preview of `text`, the
   * markdown a field of a form holds, or the words to show for why there is
   * none (`previewMarkdown.ts`).
   */
  readonly previewMarkdown: (text: string) => Effect.Effect<Previewed>
  /**
   * Asks the lookup of `block` for `request`, as JSON its block's schema
   * decodes (`lookup.ts`): the reply its block gave, or the words to show
   * for why there is none.
   */
  readonly lookup: (block: BlockView["block"], request: Schema.Json) => Effect.Effect<LookedUp>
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
  act: () => Effect.succeed(undefined),
  enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
  enterOutput: () => Effect.succeed(undefined),
  markDone: () => Effect.succeed(undefined),
  resolve: () => Effect.succeed(undefined),
  trust: () => Effect.void,
  forgetTrust: () => Effect.void,
  reload: () => Effect.void,
  hide: () => Effect.void,
  keepWidth: () => Effect.void,
  pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
  previewMarkdown: () =>
    Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers this window." }),
  lookup: () =>
    Effect.succeed({ _tag: "Failed", said: "No engine answers this window's lookups." }),
})

/** The view of `block` the engine sent last, if it sent one. */
export function useBlockView(block: string | undefined): BlockView | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => (block === undefined ? undefined : live.get().blocks.get(block))
  return useSyncExternalStore(live.subscribe, select, select)
}

/** Each block's view the engine sent last, by id (`Live.blocks`). */
export function useBlockViews(): ReadonlyMap<string, BlockView> {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().blocks
  return useSyncExternalStore(live.subscribe, select, select)
}

/**
 * Whether the window shows instructions in place of running blocks: as
 * the settings give it until the window has read the session, then the
 * mode the window has read each instruction for (`Live.instructionMode`).
 * Off until the settings are read.
 */
export function useInstructionMode(): boolean {
  const { live, settings } = useContext(FollowingContext)
  const selectRead = () => live.get().instructionMode
  const read = useSyncExternalStore(live.subscribe, selectRead, selectRead)
  const selectSetting = () => instructionModeOf(settings)
  const setting = useSyncExternalStore(settings.subscribe, selectSetting, selectSetting)
  return read ?? setting
}

/**
 * What the block at `index` in the runbook shows, filled, when it reads a
 * value (`SessionView.shown`); else none, and it shows its text as written.
 */
export function useShown(index: number): ShownView | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().shown?.get(index)
  return useSyncExternalStore(live.subscribe, select, select)
}

/** What each block that reads a value shows, filled, by its place in the runbook (`useShown`'s for every block). */
export function useShownViews(): ReadonlyMap<number, ShownView> | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().shown
  return useSyncExternalStore(live.subscribe, select, select)
}

/** The session's runbook as the engine holds it, once the window has read the session. */
export function useDocument(): DocumentView | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().document
  return useSyncExternalStore(live.subscribe, select, select)
}

/** Why the session holds back a reload of its runbook, while it does. */
export function useReloadHeld(): ReloadHeld | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().reloadHeld
  return useSyncExternalStore(live.subscribe, select, select)
}

/** Why the session watches nothing, once it stopped. */
export function useUnwatched(): Unwatched | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().unwatched
  return useSyncExternalStore(live.subscribe, select, select)
}

/** Why the session is not saved, while it isn't. */
export function useNotSaved(): NotSaved | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().notSaved
  return useSyncExternalStore(live.subscribe, select, select)
}

/** Why the window no longer follows the session, when it doesn't. */
export function useEnded(): string | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().ended
  return useSyncExternalStore(live.subscribe, select, select)
}

/** The session's trust, once the window has read it. */
export function useTrust(): TrustState | undefined {
  const { live } = useContext(FollowingContext)
  const select = () => live.get().trust
  return useSyncExternalStore(live.subscribe, select, select)
}

/** What came of the last ask to trust the session. */
export function useTrusting(): Trusting {
  const { trusting } = useContext(FollowingContext)
  return useSyncExternalStore(trusting.subscribe, trusting.get, trusting.get)
}

/** What came of the last ask to reload `block`'s files, if the person asked. */
export function useReloading(block: BlockView["block"]): Reloading | undefined {
  const { reloading } = useContext(FollowingContext)
  const select = () => reloading.get().get(block)
  return useSyncExternalStore(reloading.subscribe, select, select)
}

/** What the person hid in `runbook`, as the settings now say, and a way to hide more there. */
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

/** The session's folder, once the window has read it (`sessionFolder.ts`). */
export function useSessionFolder(): string | undefined {
  const { sessionFolder } = useContext(FollowingContext)
  return useSyncExternalStore(sessionFolder.subscribe, sessionFolder.get, sessionFolder.get)
}

/** What `block`'s open source views show, or nothing while none is open. */
export function useScriptFiles(block: BlockView["block"]): ScriptFilesShown | undefined {
  const { scriptFiles } = useContext(FollowingContext)
  const select = () => scriptFiles.get(block)
  return useSyncExternalStore(scriptFiles.subscribe, select, select)
}

/**
 * What Update would write in `block`, while its view shows it rendered at a
 * version (`state`): the view is open for that version until it shows
 * another, or none.
 */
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

/**
 * The window following `session` in `engine`, from its runbook and the
 * settings as the window read them (`opened`). `start` follows the session
 * and the settings until the function it returns is called, which a
 * component calls from its effect.
 */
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
  // A semaphore lets its waiters in in the order they came.
  const inTurn = Semaphore.makeUnsafe(1)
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
    act: (block, request) => inTurn.withPermit(ask(engine, session, block, request)),
    enter: (block, values, parts) => {
      const long = valuesTooLong(values, parts)
      return long === undefined
        ? inTurn.withPermit(enterValues(engine, session, block, values, parts))
        : Effect.succeed({ said: long, sequence: undefined })
    },
    enterOutput: (block, output, value) => {
      const outputs = [{ ...output, value }]
      const long = tooLongToEnter(outputs)
      return long === undefined
        ? inTurn.withPermit(
            answered(
              Effect.map(engine.EnterOutputs({ session, block, outputs }), enteredOutputs),
              block,
              (said) => said,
            ),
          )
        : Effect.succeed(long)
    },
    markDone: (block, done) =>
      inTurn.withPermit(
        answered(
          Effect.as(engine.MarkDone({ session, block, done }), undefined),
          block,
          (said) => said,
        ),
      ),
    resolve: (block, approval, approve) =>
      inTurn.withPermit(
        answered(
          Effect.as(engine.ResolveApproval({ session, approval, approve }), undefined),
          block,
          (said) => said,
        ),
      ),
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
        trusting.set({ ...before, asking: true })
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

/** Sends `request` for `block`, and gives what to tell the person about the answer. */
const ask = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
  request: ViewRequest,
): Effect.Effect<string | undefined> => {
  const asked = (() => {
    switch (request._tag) {
      // With the version of the next run the frame drew, which the engine runs only while it is the block's.
      case "RunBlock": {
        // A reply to the question the window shows, never sent ahead: its two keys only, so a
        // view that sent no subject, or `ahead`, sends nothing the engine takes.
        const reply = request.answer
        return Effect.map(
          engine.RunBlock({
            session,
            block,
            ...(reply === undefined
              ? {}
              : { answer: { choice: reply.choice, subject: reply.subject } }),
            ...(request.nextRunVersion === undefined
              ? {}
              : { nextRunVersion: request.nextRunVersion }),
            // The next files' version an Update names, which the engine writes only while it is theirs.
            ...(request.nextFilesVersion === undefined
              ? {}
              : { nextFilesVersion: request.nextFilesVersion }),
          }),
          (result) => ran(result, reply !== undefined),
        )
      }
      case "CancelBlock":
        return Effect.map(
          engine.CancelBlock({
            session,
            block,
            ...(request.subject === undefined ? {} : { subject: request.subject }),
          }),
          cancelled,
        )
      case "ResetBlock":
        return Effect.as(engine.ResetBlock({ session, block }), undefined)
      case "SetValues": {
        const long = valuesTooLong(request.values, request.parts)
        if (long !== undefined) return Effect.succeed(long)
        return Effect.map(
          engine.SetValues({
            session,
            block,
            values: request.values,
            ...(request.parts === undefined ? {} : { parts: request.parts }),
          }),
          entered,
        )
      }
      case "ActOnCredential":
        return Effect.map(engine.ActOnCredential({ session, block, action: request.action }), acted)
      default: {
        const unhandled: never = request
        throw new Error(`The window can't ask the engine for ${JSON.stringify(unhandled)}.`)
      }
    }
  })()
  return answered(asked, block, (said) => said)
}

/**
 * Enters `values` in `block`'s form, then `parts`, and gives what to tell
 * the person and the answer's sequence.
 */
const enterValues = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
  values: Extract<ViewRequest, { readonly _tag: "SetValues" }>["values"],
  parts: Extract<ViewRequest, { readonly _tag: "SetValues" }>["parts"],
): Effect.Effect<Entered> =>
  answered(
    Effect.map(
      engine.SetValues({ session, block, values, ...(parts === undefined ? {} : { parts }) }),
      (result) => ({
        said: entered(result),
        sequence: result.sequence,
      }),
    ),
    block,
    (said) => ({ said, sequence: undefined }),
  )

/**
 * What asking the engine for a view's request, or to answer an agent's,
 * fails with: what it refuses, and a call it never answered.
 */
type AskFailure = Effect.Error<
  ReturnType<EngineClient[ViewRequest["_tag"] | "ResolveApproval" | "EnterOutputs" | "MarkDone"]>
>

/** A failed ask's lines here say only the failure: the view the person asked from shows what came of it. */
const SAID = failureLines("")

/** What `asked` gives, or, when it failed, what to tell the person, as `failed` gives it. */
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
      Forbidden: () => Effect.succeed(failed(SAID.refused("that"))),
      InstructionModeOn: () => Effect.succeed(failed(SAID.instructionModeOn)),
      UnknownApproval: () =>
        Effect.succeed(
          failed("The engine no longer holds the agent's request: it was answered or withdrawn."),
        ),
      RpcClientError: (error) => Effect.succeed(failed(SAID.unanswered(error))),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(failed(SAID.failed(cause)))),
  )

/**
 * What a run's answer says, when the run did not start. `naming` says the
 * run answered its block's question, naming its subject: asked again, the
 * person is told why.
 */
function ran(result: RunResult, naming: boolean): string | undefined {
  switch (result._tag) {
    case "Started":
    case "Submitted":
      return undefined
    case "AwaitingApproval":
      return "It runs once you approve it."
    case "Refused":
      return refused(result.reason)
    // The block asks its question, in place of its buttons.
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

/**
 * A field as a said line names it: by its label, as the form shows it, its
 * invisible characters marked (`markedOneLine`), so none reorders the line.
 */
const named = (field: string): string => markedOneLine(fieldLabel(field))

/** Why the engine didn't run a block, each field by its label, as the form shows it. */
function refused(reason: Refusal): string {
  switch (reason._tag) {
    case "Blocked":
      return "It didn't run: it is waiting, as it says above."
    case "NeedsInput":
      return `It didn't run: it needs ${reason.fields.map(named).join(", ")}.`
    case "NeedsReview":
      return `It didn't run: ${reason.unreviewed.map(named).join(", ")} in ${reason.form} are not reviewed.`
    case "AlreadyRunning":
      return "It is already running."
    case "AlreadyDone":
      return "It is done already: reset it to run it again."
    case "Misconfigured":
      return "Its configuration has errors, so it doesn't run."
    case "Hidden":
      return "It didn't run: it was hidden by then."
    // The engine renews a next run when a value is typed in a form it reads, the same value or one the
    // form's starting values still hide, and when it or a block it reads runs: true words for each.
    case "NextRunChanged":
      return "It didn't run: what it runs was drawn again before your click reached it. Read it, then run it again."
    case "QuestionGone":
      return "It didn't run: the question it asked doesn't hold any more. Run it again."
    case "QuestionUnchecked":
      return "It didn't run: Runbooks couldn't tell in time whether its question still holds. Answer again."
    // The window sends only a choice the question it shows offers: the block changed since.
    case "NotOffered":
      return "It didn't run: its question doesn't offer that answer any more. Run it again."
    // The window sends only replies, never an answer ahead: the engine took it for one.
    case "ReplyOnly":
      return "It didn't run: that answer is taken only as a reply to the question that offers it. Run it again."
    case "NextFilesChanged":
      return "It didn't write anything: a value it reads or a file it writes changed since the changes were shown. Check them as they are now, then update again."
    // Only an agent's Update is refused so, and the window is a person.
    case "OutputChanged":
      return "It didn't write anything: a file it writes changed since it last wrote it."
    default: {
      const unhandled: never = reason
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** What a cancel's answer says, when it cancelled nothing. */
function cancelled(result: CancelResult): string | undefined {
  switch (result) {
    case "cancelled":
      return undefined
    case "notRunning":
      return "It wasn't running, so nothing was cancelled."
    // Another answer took the question first: the block shows what came of it.
    case "notAsked":
      return "It no longer asked that question, so nothing was cancelled."
    default: {
      const unhandled: never = result
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** What entering values says: each value not entered. A field's error shows on the field. */
function entered(result: SetValuesResult): string | undefined {
  const rejected = Object.entries(result.rejected)
  return rejected.length === 0
    ? undefined
    : rejected.map(([field, why]) => `${markedOneLine(field)}: ${why}`).join(" ")
}

const COUNT = new Intl.NumberFormat("en-US")

/**
 * Why values can't be sent as `sent`, or undefined: they come to more
 * than `LIMITS.maxValuesChars` characters as JSON, the protocol's bound on
 * the values, the parts or the outputs one call enters, which the engine
 * client refuses to encode. A quote or a backslash is two
 * characters as JSON.
 */
export const tooLongToEnter = (sent: unknown): string | undefined => {
  const chars = JSON.stringify(sent).length
  return chars > LIMITS.maxValuesChars
    ? `Too long to enter: it comes to ${COUNT.format(chars)} characters as JSON, more than the ${COUNT.format(LIMITS.maxValuesChars)} Runbooks takes at once. A quote or a backslash counts as two.`
    : undefined
}

/** Why a form's `values` and `parts` can't be sent, each bounded alone as the protocol bounds them, or undefined. */
const valuesTooLong = (values: unknown, parts: unknown): string | undefined =>
  tooLongToEnter(values) ?? (parts === undefined ? undefined : tooLongToEnter(parts))

/** What entering a value in place of an output says, when it was not entered. */
function enteredOutputs(result: EnterOutputsResult): string | undefined {
  const [first] = result.rejected
  if (first === undefined) return undefined
  switch (first.reason) {
    // The runbook changed since the window drew the env: it draws the env as it reads now.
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

/** What a credential action's answer says, when it was not taken. */
function acted(result: ActResult): string | undefined {
  switch (result._tag) {
    case "Accepted":
      return undefined
    case "AwaitingApproval":
      return "It goes ahead once you approve it."
    case "NotAllowed":
      return `It can't do that while it is ${result.state}.`
    // A target typed at a level that takes one: why, in the provider's words, shown at the field.
    case "NotOffered":
      return result.message !== undefined
        ? result.message
        : `It doesn't offer ${result.value ?? "no choice"} for its ${result.field}. It offers: ${result.offered.join(", ")}.`
    // The provider's words, which the engine redacted, cut and marked.
    case "ListingFailed":
      return `It couldn't list the targets at the ${result.level} level: ${result.message}`
    case "InUse":
      return `It can't change this login while ${result.by.join(", ")} ${result.by.length === 1 ? "is" : "are"} running with it. Try again once ${result.by.length === 1 ? "it ends" : "they end"}.`
    // Only an agent's action is refused so, and the window is a person.
    case "Refused":
      return "It didn't go ahead: a form it reads is not Submitted yet."
    default: {
      const unhandled: never = result
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}
