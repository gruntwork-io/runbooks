import { Effect } from "effect"
import {
  type DocumentBlock,
  type DocumentView,
  type EngineClient,
  type SessionId,
  type TrustResult,
  type TrustState,
  waitsForTrust,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, defectText, failureLines } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

const NOT_TRUSTED = failureLines(", so nothing was trusted")

export interface Trusting {
  readonly changed?: {
    readonly shown: TrustState["hash"]
    readonly hash: TrustState["hash"]
    readonly blocks: DocumentView["blocks"]
  }
  readonly failed?: string
  readonly asking?: true
}

export type TrustingStore = Store<Trusting>

export const makeTrustingStore = (): TrustingStore & {
  readonly set: (trusting: Trusting) => void
} => makeStore<Trusting>({})

export const changeOver = (trusting: Trusting, drawn: DocumentView): Trusting["changed"] =>
  trusting.changed?.shown === drawn.hash ? trusting.changed : undefined

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

/** What the trust notice is drawn from, while there is one. */
export function trustAskedOf({
  trust,
  trusting,
  document,
  instructionMode,
  ended,
}: {
  readonly trust: TrustState | undefined
  readonly trusting: Trusting
  readonly document: DocumentView
  readonly instructionMode: boolean
  readonly ended?: string | undefined
}) {
  if (trust === undefined || trust.trusted || instructionMode || ended !== undefined)
    return undefined
  const changed = changeOver(trusting, document)
  const blocks = changed?.blocks ?? document.blocks
  const configured = blocks.filter((block): block is Configured => block._tag === "Configured")
  if (!configured.some(waitsForTrust)) return undefined
  return { trust, trusting, changed, blocks, configured }
}

const answered = (
  engine: EngineClient,
  session: SessionId,
  shown: TrustState["hash"],
  result: TrustResult,
) => {
  switch (result._tag) {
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
      Forbidden: (error) => failed(NOT_TRUSTED.refused(error.command)),
      RpcClientError: (error) => failed(NOT_TRUSTED.unanswered(error)),
    }),
    catchUnlessInterrupted((cause) => failed(NOT_TRUSTED.failed(cause))),
  )
}

export const askToForgetTrust = (engine: EngineClient, session: SessionId): Effect.Effect<void> =>
  engine
    .ForgetTrust({ session })
    .pipe(
      catchUnlessInterrupted((cause) =>
        Effect.logWarning(`The runbook's trust was not forgotten: ${defectText(cause)}`),
      ),
    )
