import { Effect } from "effect"
import type { EngineClient, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

export type SessionFolderStore = Store<string | undefined>

export const makeSessionFolderStore = (): SessionFolderStore & {
  readonly set: (folder: string | undefined) => void
} => makeStore<string | undefined>(undefined)

export const NO_SESSION_FOLDER: SessionFolderStore = makeSessionFolderStore()

export const readSessionFolder = (
  engine: EngineClient,
  session: SessionId,
  set: (folder: string) => void,
): Effect.Effect<void> =>
  engine.GetSessionFolder({ session }).pipe(
    Effect.flatMap(({ folder }) => Effect.sync(() => set(folder))),
    catchUnlessInterrupted(() => Effect.void),
  )

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const shortenedIn = (folder: string | undefined, text: string): string => {
  const root = folder?.replace(/[\\/]+$/, "")
  if (root === undefined || root.length < 2) return text
  return text.replace(
    new RegExp(`(?<![\\w.\\\\/-])${escaped(root)}(?=[\\\\/]|[^\\w.-]|$)`, "g"),
    "session",
  )
}
