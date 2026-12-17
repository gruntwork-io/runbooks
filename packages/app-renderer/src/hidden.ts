import { Effect } from "effect"
import type { EngineClient, SessionId, Settings } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

export function hiddenKeysIn(
  hidden: Settings["hiddenInRunbooks"],
  runbook: string,
): ReadonlyArray<string> {
  return hidden.find((entry) => entry.runbook === runbook)?.keys ?? []
}

export type NotKeptStore = Store<ReadonlyMap<string, string>> & {
  readonly keep: (key: string, why: string | undefined) => void
}

export function makeNotKeptStore(): NotKeptStore {
  const store = makeStore<ReadonlyMap<string, string>>(new Map())
  return {
    ...store,
    keep: (key, why) => {
      const next = new Map(store.get())
      if (why === undefined) next.delete(key)
      else next.set(key, why)
      store.set(next)
    },
  }
}

const UNANSWERED = "The app did not answer as it should."

export const askToHide = (
  engine: EngineClient,
  settings: { readonly set: (settings: Settings) => void },
  session: SessionId,
  key: string,
): Effect.Effect<string | undefined> =>
  engine.HideInRunbook({ session, key }).pipe(
    Effect.map((answer) => {
      if (answer._tag === "Changed") {
        settings.set(answer.settings.settings)
        return undefined
      }
      return answer.problem._tag === "Newer"
        ? "A newer version of Runbooks wrote its settings file, so this one changes nothing in it."
        : `Its settings file cannot be changed. ${answer.problem.reason}`
    }),
    Effect.catchTag("SettingsNotSaved", ({ message }) => Effect.succeed(message)),
    catchUnlessInterrupted(() => Effect.succeed(UNANSWERED)),
  )
