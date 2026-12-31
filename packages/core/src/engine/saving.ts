import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { DateTime, Effect, Option, Schema, Semaphore } from "effect"
import type { CredentialState } from "../credential/lifecycle.ts"
import type { CredentialEnv } from "../credential/provider.ts"
import type { SessionDatabaseError } from "../errors/index.ts"
import type { CredentialStore } from "./credentialStore.ts"
import type { Credentials, PlacedSlot } from "./credentials.ts"
import { type Form, savedValuesOf } from "./form.ts"
import type { Written } from "./nextFiles.ts"
import type {
  EngineEvent,
  Finished,
  NotSaved,
  Origin,
  SessionName,
  SessionView,
  TickKey,
} from "./protocol.ts"
import type {
  BlockRecord,
  EnteredOutputs,
  HeldRunbook,
  Run,
  RunState,
  Slot,
  Wrote,
} from "./session.ts"
import {
  notSavedOf,
  problemOf,
  type Resume,
  MAX_SAVED_PAYLOAD_CHARS,
  type Saved,
  type SavedCredential,
  type SavedEntered,
  type SavedKind,
  SavedOverview,
  type SavedOwned,
  type SavedReview,
  type SavedRun,
  type SavedValues,
  savedEarlierChangesOf,
  savedTicksOf,
  type SaveOutcome,
  type SessionSaver,
  UNENCRYPTED_NOT_SAVED,
} from "./sessionStore.ts"

const sameOverview = Schema.toEquivalence(SavedOverview)

export const startedBy = (origin: Origin | undefined): { readonly startedBy?: "agent" } =>
  origin === "agent" ? { startedBy: origin } : {}
const submittedBy = (origin: Origin | undefined): Saved => ({
  kind: "run",
  payload: { _tag: "Submitted", ...startedBy(origin) },
})
const RESET_AFTER_SUBMIT: Saved = { kind: "run", payload: { _tag: "ResetAfterSubmit" } }

type SubmitState = "never" | "submitted" | "reset"

interface SavedBlock {
  readonly form: Form | undefined
  readonly submittedForm: Form | undefined
  readonly confirmations: number | undefined
  readonly submitted: SubmitState | undefined
  readonly submittedBy: Origin | undefined
  readonly run: RunState | null | undefined
  readonly wrote: Wrote | undefined
  readonly written: Written | null | undefined
  readonly agentChange: boolean | undefined
  readonly credential: CredentialState | undefined
  readonly env: CredentialEnv | undefined
  readonly kept: string | undefined
  readonly loginRefused: boolean
  readonly signingOut: boolean
  readonly actedAt: number | undefined
  readonly entered: EnteredOutputs | undefined
  readonly markedDone: boolean | undefined
}

const SAVED_BLOCK_KINDS: ReadonlyArray<SavedKind> = [
  "values",
  "run",
  "owned",
  "credential",
  "entered",
  "markedDone",
]

const NOTHING_SAVED: SavedBlock = {
  form: undefined,
  submittedForm: undefined,
  confirmations: undefined,
  submittedBy: undefined,
  submitted: undefined,
  run: undefined,
  wrote: undefined,
  written: undefined,
  agentChange: undefined,
  credential: undefined,
  env: undefined,
  kept: undefined,
  loginRefused: false,
  signingOut: false,
  actedAt: undefined,
  entered: undefined,
  markedDone: undefined,
}

const sameSavedValues = (a: Form, b: Form | undefined): boolean =>
  a === b ||
  (b !== undefined && JSON.stringify(savedValuesOf(a)) === JSON.stringify(savedValuesOf(b)))

const submittedFormOf = (form: BlockRecord["form"]): Form | undefined =>
  form === undefined || form.submit.state === "never" || form.submit.last === form.now
    ? undefined
    : form.submit.last

const savedForm = (form: Form, submitted: Form | undefined): SavedValues => {
  const saved = savedValuesOf(form)
  if (submitted === undefined || sameSavedValues(submitted, form)) return saved
  const both = { ...saved, submitted: savedValuesOf(submitted) }
  return JSON.stringify(both).length > MAX_SAVED_PAYLOAD_CHARS ? saved : both
}

/** Another block's checkout gives a done run a new state that holds the same outputs. */
const sameRun = (a: RunState | null | undefined, b: RunState | null | undefined): boolean =>
  (a ?? null) === (b ?? null) ||
  (a?._tag === "Done" && b?._tag === "Done" && a.outputs === b.outputs)

/** A framed page fills its form as it loads, so only a reset of one is surely a person's. */
const formChanged = (last: SavedBlock, now: SavedBlock): boolean => {
  const byView =
    now.form !== undefined &&
    now.form.length > 0 &&
    now.form.every(({ field }) => field.setBy === "view")
  if (byView) return now.submitted !== last.submitted && now.submitted === "reset"
  return (
    (last.form !== undefined &&
      (!sameSavedValues(last.form, now.form) ||
        !sameSavedValues(last.submittedForm ?? last.form, now.submittedForm ?? now.form))) ||
    now.confirmations !== last.confirmations ||
    (now.submitted ?? "never") !== (last.submitted ?? "never")
  )
}

const FORSAKEN_KINDS = SAVED_BLOCK_KINDS.filter((kind) => kind !== "owned")

type SavedRecord = Pick<
  BlockRecord,
  "run" | "wrote" | "form" | "readsChanged" | "entered" | "markedDone"
>

const submitterOf = (blockRecord: SavedRecord | undefined): Origin | undefined => {
  const submit = blockRecord?.form?.submit
  return submit?.state === "submitted" ? submit.by : undefined
}

export interface Rows {
  readonly run: (run: Run) => SavedRun
  readonly reset: (wrote: Wrote) => SavedRun
  readonly owned: (written: Written | null, agentChange: boolean) => SavedOwned | undefined
  readonly entered: (entered: EnteredOutputs) => SavedEntered
  readonly sameEntered: (a: EnteredOutputs | undefined, b: EnteredOutputs | undefined) => boolean
}

export interface SavingHost {
  readonly rows: Rows
  readonly saver: SessionSaver
  readonly resume: Pick<Resume, "overview" | "earlierChanges" | "credentials"> | undefined
  readonly runbook: () => Pick<
    HeldRunbook,
    "document" | "slots" | "blockIndices" | "credentialSlotAt" | "fileHashes"
  >
  readonly recordOf: (index: number) => SavedRecord | undefined
  readonly credentials: Pick<
    Credentials,
    "stateOf" | "loginToSave" | "loginRefused" | "actedAt" | "signingOut"
  >
  readonly store: Pick<CredentialStore, "get">
  readonly sessionName: () => SessionName
  readonly ticks: () => ReadonlyMap<TickKey, boolean>
  readonly earlierChanges: () => Resume["earlierChanges"]
  readonly overviewToSave: () => SavedOverview
  readonly finished: () => Finished | undefined
  readonly trustChosen: () => boolean
  readonly closing: () => boolean
  readonly updateRunning: (
    change: (emit: (event: EngineEvent) => void) => void,
  ) => Effect.Effect<void>
}

export interface Saving {
  readonly persist: Effect.Effect<void>
  readonly saveReview: (reviewed: SavedReview) => Effect.Effect<void>
  readonly forgetTrust: Effect.Effect<void>
  readonly view: () => Pick<SessionView, "notSaved">
  readonly startOver: (removed: ReadonlyArray<BlockId>) => void
  readonly storeSizes: () => Readonly<Record<string, number>>
}

interface StateChange {
  readonly kind: SavedKind
  readonly save: () => Effect.Effect<SaveOutcome, SessionDatabaseError>
  readonly done: () => void
}

const changesOfState = <A>(
  kind: SavedKind,
  now: () => A,
  last: A | undefined,
  save: (state: A) => Effect.Effect<SaveOutcome, SessionDatabaseError>,
): (() => ReadonlyArray<StateChange>) => {
  let saved = last ?? now()
  return () => {
    const state = now()
    if (state === saved) return []
    const done = () => {
      saved = state
    }
    return [{ kind, save: () => save(state), done }]
  }
}

const savedNow = (
  {
    recordOf,
    runbook,
    credentials,
    store,
  }: Pick<SavingHost, "recordOf" | "runbook" | "credentials" | "store">,
  slot: Slot,
): SavedBlock => {
  const blockRecord = recordOf(slot.index)
  const run = blockRecord?.run
  const task = ifClass(slot.node, "task") !== undefined
  const credential = runbook().credentialSlotAt.has(slot.index)
  const login = credential ? credentials.stateOf(slot.index) : undefined
  return {
    form: blockRecord?.form?.now,
    submittedForm: submittedFormOf(blockRecord?.form),
    confirmations: blockRecord?.form?.confirmations,
    submitted:
      ifClass(slot.node, "form") === undefined
        ? undefined
        : (blockRecord?.form?.submit.state ?? "never"),
    submittedBy: submitterOf(blockRecord),
    run: task ? (run?.state ?? null) : undefined,
    wrote: task && run === undefined ? blockRecord?.wrote : undefined,
    written: task
      ? ((run === undefined ? blockRecord?.wrote?.written : run.written) ?? null)
      : undefined,
    agentChange: task ? blockRecord?.readsChanged?.by.has("agent") === true : undefined,
    credential: login,
    env: credential ? store.get(slot.id) : undefined,
    // A value newly kept masked changes what a login saves, not its state.
    kept: credential
      ? JSON.stringify(credentials.loginToSave(slot.index)?.sourceSecrets)
      : undefined,
    loginRefused: credential && credentials.loginRefused(slot.index),
    signingOut: credential && credentials.signingOut(slot.index),
    actedAt: credential ? credentials.actedAt(slot.index) : undefined,
    entered: blockRecord?.entered,
    markedDone: blockRecord?.markedDone === true,
  }
}

const notSavedAfter = (
  saver: SessionSaver,
  refusal: SessionDatabaseError | undefined,
): NotSaved | undefined => {
  if (saver.locked()) return UNENCRYPTED_NOT_SAVED
  return refusal === undefined ? Option.getOrUndefined(saver.inMemory) : notSavedOf(refusal)
}

const loginRows = ({ saver, resume }: Pick<SavingHost, "saver" | "resume">) => {
  const saved = new Set(resume?.credentials.keys())
  return {
    has: (block: BlockId) => saved.has(block),
    put: (
      block: BlockId,
      payload: SavedCredential,
      files: Readonly<Record<string, string>>,
    ): Effect.Effect<SaveOutcome, SessionDatabaseError> =>
      Effect.tap(saver.put(block, { kind: "credential", payload }, files), () =>
        Effect.sync(() => saved.add(block)),
      ),
    drop: (block: BlockId): Effect.Effect<void, SessionDatabaseError> =>
      Effect.tap(saver.drop(block, "credential"), () => Effect.sync(() => saved.delete(block))),
    forget: (block: BlockId) => saved.delete(block),
  }
}

export const makeSaving = Effect.fnUntraced(function* (host: SavingHost) {
  const { rows, saver, resume, runbook, recordOf, credentials, sessionName, ticks } = host
  const { earlierChanges, overviewToSave, finished, trustChosen, closing, updateRunning } = host
  let notSaved = notSavedAfter(saver, undefined)
  let saved: {
    trust: boolean
    readonly blocks: Map<number, SavedBlock>
  } = { trust: false, blocks: new Map() }
  let review: SavedReview | undefined
  let savedReview: SavedReview | undefined
  const states = [
    changesOfState("ticks", ticks, undefined, (now) => saver.ticks(savedTicksOf(now))),
    changesOfState("earlierChanges", earlierChanges, resume?.earlierChanges, (now) =>
      saver.earlierChanges(savedEarlierChangesOf(now)),
    ),
  ]
  let savedOverview: SavedOverview = resume?.overview ?? {}
  let savedRunbook = runbook().document.hash.runbook
  let savedName = sessionName()
  const saving = yield* Semaphore.make(1)
  let refusalsWarned: ReadonlySet<string> = new Set()
  const removedSaved = new Set<BlockId>()

  const somebodyChanged = (last: SavedBlock, now: SavedBlock): boolean =>
    formChanged(last, now) ||
    !sameRun(last.run, now.run) ||
    now.wrote?.run !== last.wrote?.run ||
    !rows.sameEntered(last.entered, now.entered) ||
    (now.markedDone ?? false) !== (last.markedDone ?? false) ||
    now.actedAt !== last.actedAt

  const logins = loginRows(host)

  const credentialWrite = (
    slot: PlacedSlot,
    state: CredentialState | undefined,
    files: Readonly<Record<string, string>>,
  ): Effect.Effect<SaveOutcome | void, SessionDatabaseError> | undefined => {
    if (credentials.loginRefused(slot.index)) return logins.drop(slot.id)
    const login = credentials.loginToSave(slot.index)
    switch (state?._tag) {
      case "Ready":
        return login && logins.put(slot.id, login, files)
      case "SignedOut":
      case "Expired":
      case "RequirementNotMet":
      case "SigningInTo":
        return logins.drop(slot.id)
      case "Switching":
      case "SigningIn":
      case "ChoosingTarget":
      case "Detecting":
      case "Unavailable":
        // A login whose row was dropped is saved again only once it is Ready.
        return login && logins.has(slot.id) ? logins.put(slot.id, login, files) : undefined
      case undefined:
      case "Found":
      case "Confirming":
        return undefined
    }
  }

  const forsaken = new Map<string, ReadonlyArray<SavedKind>>()

  const forsakeState = (kind: SavedKind) => {
    forsaken.set("", Array.from(new Set([...(forsaken.get("") ?? []), kind])))
  }

  const savePass: Effect.Effect<void> = Effect.suspend(() => {
    const locked = saver.locked()
    let runbookChanged: Effect.Effect<void> = Effect.void
    if (savedRunbook !== runbook().document.hash.runbook) {
      savedRunbook = runbook().document.hash.runbook
      runbookChanged = saver.runbookChanged(savedRunbook)
    }
    const problems = new Set<string>()
    const warnOf = (error: SessionDatabaseError) =>
      Effect.suspend(() => {
        const problem = problemOf(error)
        const told = refusalsWarned.has(problem) || problems.has(problem)
        problems.add(problem)
        return told ? Effect.void : Effect.logWarning(problem)
      })
    let lastRefusal: SessionDatabaseError | undefined
    const noteRefusal = (error: SessionDatabaseError) =>
      Effect.suspend(() => {
        lastRefusal = error
        return warnOf(error)
      })
    const writes: Array<Effect.Effect<void>> = []
    const write = (save: Effect.Effect<unknown, SessionDatabaseError>, done: () => void) =>
      writes.push(save.pipe(Effect.andThen(Effect.sync(done)), Effect.catch(noteRefusal)))
    const writeState = (
      save: Effect.Effect<SaveOutcome | void, SessionDatabaseError>,
      done: () => void,
    ) =>
      writes.push(
        Effect.suspend(() => (saver.locked() ? Effect.succeed("locked" as const) : save)).pipe(
          Effect.map((outcome) => {
            if (outcome !== "locked") done()
          }),
          Effect.catch(noteRefusal),
        ),
      )
    const record = saved
    if (trustChosen() && !record.trust)
      write(saver.trust(runbook().document.hash.combined), () => {
        record.trust = true
      })
    const finishedAt = finished()?.at
    if (finishedAt !== undefined) write(saver.finish(DateTime.toEpochMillis(finishedAt)), () => {})
    if (sessionName() !== savedName) {
      const name = sessionName()
      writes.push(
        saver.rename(name).pipe(
          Effect.andThen(
            Effect.sync(() => {
              savedName = name
            }),
          ),
          Effect.catch(warnOf),
        ),
      )
    }
    if (locked) {
      savedReview = review
      for (const { kind, done } of states.flatMap((changes) => changes())) {
        done()
        forsakeState(kind)
      }
      removedSaved.clear()
      for (const slot of runbook().slots) {
        if (runbook().blockIndices.get(slot.id) !== slot.index) continue
        const last = record.blocks.get(slot.index)
        const now = savedNow(host, slot)
        if (last !== undefined && somebodyChanged(last, now)) forsaken.set(slot.id, FORSAKEN_KINDS)
        record.blocks.set(slot.index, now)
      }
      // The overview may count a step whose own rows are deleted here.
      if (forsaken.size > 0) forsakeState("overview")
      for (const [block, kinds] of forsaken)
        write(saver.forsake(block, kinds), () => forsaken.delete(block))
    } else {
      if (review !== undefined && review !== savedReview) {
        const reviewed = review
        writeState(saver.review(reviewed), () => {
          savedReview = reviewed
        })
      }
      for (const { save, done } of states.flatMap((changes) => changes())) writeState(save(), done)
      for (const block of removedSaved)
        writeState(
          Effect.forEach(SAVED_BLOCK_KINDS, (kind) => saver.drop(block, kind), {
            discard: true,
          }),
          () => {
            removedSaved.delete(block)
            logins.forget(block)
            const back = runbook().slots.find((slot) => slot.id === block)
            if (back !== undefined) record.blocks.delete(back.index)
          },
        )
      let marks = writes.length
      for (const slot of runbook().slots) {
        if (runbook().blockIndices.get(slot.id) !== slot.index) continue
        const last = record.blocks.get(slot.index) ?? NOTHING_SAVED
        const now = savedNow(host, slot)
        const mark = (part: Partial<SavedBlock>) => () => {
          record.blocks.set(slot.index, {
            ...(record.blocks.get(slot.index) ?? NOTHING_SAVED),
            ...part,
          })
        }
        const files = runbook().fileHashes.get(slot.id) ?? {}
        const { form, submittedForm, confirmations, submitted, submittedBy: by } = now
        const { run: state, wrote, written, agentChange } = now
        if (form !== undefined && (form !== last.form || submittedForm !== last.submittedForm))
          writeState(
            saver.put(slot.id, { kind: "values", payload: savedForm(form, submittedForm) }, files),
            mark({ form, confirmations, submittedForm }),
          )
        if (submitted !== undefined && (submitted !== last.submitted || by !== last.submittedBy))
          writeState(
            submitted === "submitted"
              ? saver.put(slot.id, submittedBy(by), files)
              : submitted === "reset"
                ? saver.put(slot.id, RESET_AFTER_SUBMIT, files)
                : saver.drop(slot.id, "run"),
            mark({ submitted, submittedBy: by }),
          )
        const run = recordOf(slot.index)?.run
        if (
          ifClass(slot.node, "task") !== undefined &&
          (state !== last.run || wrote !== last.wrote)
        )
          writeState(
            run !== undefined
              ? saver.put(slot.id, { kind: "run", payload: rows.run(run) }, files)
              : wrote !== undefined
                ? saver.put(slot.id, { kind: "run", payload: rows.reset(wrote) }, files)
                : saver.drop(slot.id, "run"),
            mark({ run: state, wrote }),
          )
        if (
          written !== undefined &&
          agentChange !== undefined &&
          (written !== last.written || agentChange !== last.agentChange)
        ) {
          // A restored run of any task has a seed, and only one that renders reads it.
          const rendersNone = Option.exists(
            slot.runnable,
            ({ node }) => node.block.renderOutput === undefined,
          )
          const owned = rows.owned(rendersNone ? null : written, agentChange)
          writeState(
            owned === undefined
              ? saver.drop(slot.id, "owned")
              : saver.put(slot.id, { kind: "owned", payload: owned }, files),
            mark({ written, agentChange }),
          )
          // Before any value, so a crash between two writes saves no agent's value unmarked.
          if (agentChange) writes.splice(marks++, 0, ...writes.splice(-1))
        }
        const { entered, markedDone } = now
        if (entered !== last.entered)
          writeState(
            entered === undefined
              ? saver.drop(slot.id, "entered")
              : saver.put(slot.id, { kind: "entered", payload: rows.entered(entered) }, files),
            mark({ entered }),
          )
        if (markedDone !== (last.markedDone ?? false))
          writeState(
            markedDone
              ? saver.put(slot.id, { kind: "markedDone", payload: {} }, files)
              : saver.drop(slot.id, "markedDone"),
            mark({ markedDone }),
          )
        const credential = runbook().credentialSlotAt.get(slot.index)
        const { credential: login, env, kept, loginRefused, signingOut, actedAt } = now
        if (
          credential !== undefined &&
          (login !== last.credential ||
            env !== last.env ||
            kept !== last.kept ||
            loginRefused !== last.loginRefused ||
            signingOut !== last.signingOut)
        ) {
          // While a sign-out is under way, a crash or a close must open the session signed out.
          const loginWrite = signingOut
            ? logins.drop(slot.id)
            : credentialWrite(credential, login, files)
          const marked = mark({ credential: login, env, kept, loginRefused, signingOut, actedAt })
          if (loginWrite === undefined) marked()
          else writeState(loginWrite, marked)
        }
      }
      const overview = overviewToSave()
      if (!sameOverview(overview, savedOverview))
        writeState(saver.overview(overview), () => {
          savedOverview = overview
        })
    }
    return runbookChanged.pipe(
      Effect.andThen(saver.saveRow),
      Effect.matchEffect({
        onFailure: noteRefusal,
        onSuccess: () => Effect.all(writes, { discard: true }),
      }),
      Effect.andThen(
        Effect.suspend(() => {
          if (!locked && saver.locked()) return savePass
          refusalsWarned = problems
          return sayNotSaved(notSavedAfter(saver, lastRefusal))
        }),
      ),
    )
  })
  const persist: Effect.Effect<void> = Effect.uninterruptible(saving.withPermit(savePass))

  const sayNotSaved = (next: NotSaved | undefined): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (closing() || next?.message === notSaved?.message) return Effect.void
      notSaved = next
      return updateRunning((emit) =>
        emit({ _tag: "NotSavedChanged", ...(next === undefined ? {} : { notSaved: next }) }),
      )
    })

  const made: Saving = {
    persist,
    saveReview: (reviewed) =>
      Effect.suspend(() => {
        review = reviewed
        return persist
      }),
    // After any save of the trust under way: none starts again until the person trusts it.
    forgetTrust: saving.withPermit(
      Effect.suspend(() => {
        saved.trust = false
        return saver.untrust.pipe(Effect.catch((error) => Effect.logWarning(problemOf(error))))
      }),
    ),
    view: () => (notSaved === undefined ? {} : { notSaved }),
    startOver: (removed) => {
      saved = { trust: false, blocks: new Map() }
      for (const block of removed) removedSaved.add(block)
    },
    storeSizes: () => ({ savedBlocks: saved.blocks.size, removedSaved: removedSaved.size }),
  }
  return made
})
