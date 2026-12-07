/**
 * What the person asked a runbook's display blocks not to show again, as a
 * note's "Don't show me this again" asks: the `hiddenInRunbooks` setting.
 * A key hides only in the runbook it was hidden in, so two runbooks' notes
 * with the same key are hidden apart, and it lasts across launches, since
 * the engine keeps the settings.
 *
 * The window names its session and the key (`HideInRunbook`), and the
 * engine hides it in the session's runbook, merged into the settings it
 * holds, so two windows hiding at once each keep their hide. When the
 * engine keeps nothing, the window says why, by key (`NotKeptStore`), and
 * the note says it shows again next time.
 */
import { Effect } from "effect"
import type { EngineClient, SessionId, Settings } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

/** The keys hidden in `runbook`, the one hidden last first. */
export function hiddenKeysIn(
  hidden: Settings["hiddenInRunbooks"],
  runbook: string,
): ReadonlyArray<string> {
  return hidden.find((entry) => entry.runbook === runbook)?.keys ?? []
}

/** Why each key's hide in this window was not kept, by key. */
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

/** What a window says when the app answered a hide as it never should. */
const UNANSWERED = "The app did not answer as it should."

/**
 * Asks the engine, as the person, to keep `key` hidden in `session`'s
 * runbook, and keeps the settings it answers with in `settings`. It gives
 * why the engine did not keep the hide, or nothing once it did.
 */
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
