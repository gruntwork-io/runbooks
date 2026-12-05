/**
 * The session's own folder, its working folder, as the window shows a path
 * in it: from `session`, as today's output values show one
 * (displayPath.ts): `session/infra` for the clone in it, `session` for the
 * folder itself. The window reads the folder once as it follows the session
 * (`GetSessionFolder`), and keeps it in a store React reads. Until then, or
 * when the engine gives none, every value shows whole.
 *
 * It shortens text, and resolves nothing: a path that names the folder
 * another way, through a link or with `..`, shows whole.
 */
import { Effect } from "effect"
import type { EngineClient, SessionId } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

/** The session's folder, once the window has read it. */
export type SessionFolderStore = Store<string | undefined>

export const makeSessionFolderStore = (): SessionFolderStore & {
  readonly set: (folder: string | undefined) => void
} => makeStore<string | undefined>(undefined)

/** For a page rendered on its own, which follows no session: no folder, so values show whole. */
export const NO_SESSION_FOLDER: SessionFolderStore = makeSessionFolderStore()

/**
 * Reads the session's folder and gives it to `set`. A refusal, no answer or
 * a defect gives nothing: the values show whole. Interrupting it stops it.
 */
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

/**
 * `text` with each whole path of `folder` in it shown from `session`, as
 * today's `abbreviatePaths` shows it: the folder counts only where nothing
 * of a name joins it before or after, so `<folder>-old` and `x<folder>`
 * stay whole. No folder, or a root, which every path is in, leaves the
 * text as it is.
 */
export const shortenedIn = (folder: string | undefined, text: string): string => {
  const root = folder?.replace(/[\\/]+$/, "")
  if (root === undefined || root.length < 2) return text
  return text.replace(
    new RegExp(`(?<![\\w.\\\\/-])${escaped(root)}(?=[\\\\/]|[^\\w.-]|$)`, "g"),
    "session",
  )
}
