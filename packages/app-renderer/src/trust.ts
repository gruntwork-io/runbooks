/**
 * The window asking the engine to trust the session it follows, for the
 * trust prompt: what came of the last ask, in a store React reads, and the
 * ask itself; and asking it to forget that the person trusts the runbook
 * until it changes. Trust takes effect through the session's events
 * (`TrustChanged`, then each block's status), which `live.ts` follows.
 */
import { Effect } from "effect"
import type {
  DocumentView,
  EngineClient,
  SessionId,
  TrustResult,
  TrustState,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, defectText, failureLines } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

const NOT_TRUSTED = failureLines(", so nothing was trusted")

/** What came of the last ask. Empty before the first, and after one that trusted the session. */
export interface Trusting {
  /**
   * The runbook changed since the page drew it, so nothing was trusted:
   * what it holds now, which the prompt shows in place of the page's, and
   * the hash the next ask sends, while the page still draws the runbook
   * the ask was for (`shown`). Once the page draws another, the change no
   * longer holds (`changeOver`).
   */
  readonly changed?: {
    readonly shown: TrustState["hash"]
    readonly hash: TrustState["hash"]
    readonly blocks: DocumentView["blocks"]
  }
  /** Why nothing was trusted, when the ask failed. */
  readonly failed?: string
  /** An ask the engine has not answered: a second is not sent, and the prompt's button waits. */
  readonly asking?: true
}

/** What came of the last ask, for React to read (`useSyncExternalStore`). */
export type TrustingStore = Store<Trusting>

/** A store that holds nothing until `set` is called. */
export const makeTrustingStore = (): TrustingStore & {
  readonly set: (trusting: Trusting) => void
} => makeStore<Trusting>({})

/**
 * What the last ask found the runbook holds now, while the page still draws
 * `drawn`, the runbook the ask was for. Once the page draws another, what
 * it draws is what the prompt lists and trusts.
 */
export const changeOver = (trusting: Trusting, drawn: DocumentView): Trusting["changed"] =>
  trusting.changed?.shown === drawn.hash ? trusting.changed : undefined

/**
 * What the window keeps of `result`, reading what the runbook holds now when
 * it changed. The hash it keeps is the read's, not the answer's, so the
 * prompt lists and trusts one runbook when it changed again in between.
 */
const answered = (
  engine: EngineClient,
  session: SessionId,
  shown: TrustState["hash"],
  result: TrustResult,
) => {
  switch (result._tag) {
    // The prompt goes once the session's events say it is trusted.
    case "Trusted":
      return Effect.succeed<Trusting>({})
    case "HashChanged":
      return Effect.map(engine.GetDocument({ session }), ({ hash, blocks }): Trusting => ({
        changed: { shown, hash, blocks },
      }))
    default: {
      const unhandled: never = result
      throw new Error(`The window has no reading for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * Asks the engine to trust `session` for `hash`, the one the person was
 * shown, while the page draws the runbook whose hash is `shown`, and with
 * `remember` until the runbook changes; and gives what the window keeps of
 * the answer, `before` being what it kept of the last. Every failure, the
 * read after a change included, is a line that says nothing was trusted,
 * and keeps what the runbook was last said to hold, so the prompt still
 * shows it.
 */
export const askToTrust = (
  engine: EngineClient,
  session: SessionId,
  {
    shown,
    hash,
    remember,
  }: {
    readonly shown: TrustState["hash"]
    readonly hash: TrustState["hash"]
    readonly remember: boolean
  },
  before: Trusting,
): Effect.Effect<Trusting> => {
  const failed = (line: string) => Effect.succeed<Trusting>({ ...before, failed: line })
  return engine.TrustSession({ session, hash, ...(remember ? { remember } : {}) }).pipe(
    Effect.flatMap((result) => answered(engine, session, shown, result)),
    Effect.catchTags({
      UnknownSession: () => failed(NOT_TRUSTED.closed),
      Forbidden: () => failed(NOT_TRUSTED.refused("trust")),
      RpcClientError: (error) => failed(NOT_TRUSTED.unanswered(error)),
    }),
    catchUnlessInterrupted((cause) => failed(NOT_TRUSTED.failed(cause))),
  )
}

/**
 * Asks the engine to forget that the person trusts `session`'s runbook
 * until it changes (`ForgetTrust`). The session's events say what that
 * changed. Refused or failed, the trust stays remembered, and the console
 * says why, as it says why a settings change failed.
 */
export const askToForgetTrust = (engine: EngineClient, session: SessionId): Effect.Effect<void> =>
  engine
    .ForgetTrust({ session })
    .pipe(
      catchUnlessInterrupted((cause) =>
        Effect.logWarning(`The runbook's trust was not forgotten: ${defectText(cause)}`),
      ),
    )
