/**
 * What the window says when main can't read PATH again from the login
 * shell (`WatchLoginPath`), at the top of the window's pane, with or
 * without a runbook open, as the session's notices are drawn
 * (sessions/notices.tsx): what failed, that scripts keep the PATH from
 * before, and what a read needs. The window gets main's reason as words
 * only (`message`), so what to do is said once for every reason main
 * gives: SHELL names a login shell that is installed, and it finishes
 * soon and prints the environment, PATH among it, without much else (its
 * time limit and its cap). The reason says which failed.
 *
 * - Once for each failure: main numbers them (`LoginPathState`), and the
 *   notice shows for a failure until the person dismisses it. A read that
 *   fails again in the same failure, as each switch back to the app makes
 *   while the shell still fails, doesn't bring it back; a new failure,
 *   after a read that ended well, does.
 * - Gone once a read ends well.
 * - The failure the person dismissed is kept for the window's life, in the
 *   page's session storage (`sessionDismissals`), so a reload, as opening
 *   another runbook makes, doesn't bring it back either. Where the page
 *   can't keep it, it is kept until the page reloads.
 * - When the watch fails, the window keeps what it has, as agent access
 *   does (agentAccess/control.ts).
 */
import { Effect, Stream } from "effect"
import { AlertTriangle } from "lucide-react"
import { useEffect, useId, useSyncExternalStore } from "react"
import type { EngineClient, LoginPathState } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"
import { Dismiss } from "../sessions/notices.tsx"
import { makeStore, type Store } from "../store.ts"

/** Where the window keeps the failure the person dismissed last. */
export interface Dismissals {
  readonly get: () => number | undefined
  readonly set: (failure: number) => void
}

/** The session storage key of the failure dismissed last. */
const DISMISSED_KEY = "runbooks.pathNotice.dismissed"

/**
 * The page's session storage, which lasts as long as the window, through
 * reloads. One that can't be read or written keeps nothing.
 */
export const sessionDismissals = (): Dismissals => ({
  get: () => {
    try {
      const failure = Number(window.sessionStorage.getItem(DISMISSED_KEY))
      return Number.isInteger(failure) && failure > 0 ? failure : undefined
    } catch {
      return undefined
    }
  },
  set: (failure) => {
    try {
      window.sessionStorage.setItem(DISMISSED_KEY, String(failure))
    } catch {
      /* The page keeps it in memory only: a reload shows the notice again. */
    }
  },
})

/** What the window shows of main's reads of PATH now. */
export interface PathNoticeView {
  /** As main last said it. Undefined: not heard yet. */
  readonly reads: LoginPathState | undefined
  /** The failure the person dismissed last. */
  readonly dismissed: number | undefined
}

export interface PathNoticeControl {
  readonly view: Store<PathNoticeView>
  /** Hides the notice of `failure`, until a read ends well and another fails. */
  readonly dismiss: (failure: number) => void
  /** Follows the engine, until the function it returns is called. */
  readonly start: () => () => void
}

export function pathNoticeOf(
  engine: EngineClient,
  dismissals: Dismissals = sessionDismissals(),
): PathNoticeControl {
  const view = makeStore<PathNoticeView>({ reads: undefined, dismissed: dismissals.get() })
  const update = (change: Partial<PathNoticeView>) => view.set({ ...view.get(), ...change })
  return {
    view,
    dismiss: (failure) => {
      dismissals.set(failure)
      update({ dismissed: failure })
    },
    start: () => {
      const fiber = Effect.runFork(
        Stream.runForEach(engine.WatchLoginPath(), (reads) =>
          Effect.sync(() => update({ reads })),
        ).pipe(catchUnlessInterrupted(() => Effect.void)),
      )
      return () => fiber.interruptUnsafe()
    },
  }
}

/** The notice, while main's reads of PATH fail and the person hasn't dismissed this failure. */
export function PathNotice({ control }: { readonly control: PathNoticeControl }) {
  useEffect(() => control.start(), [control])
  const { reads, dismissed } = useSyncExternalStore(control.view.subscribe, control.view.get)
  const title = useId()
  if (reads?._tag !== "NotRead" || reads.failure === dismissed) return null
  return (
    <div role="status" aria-labelledby={title} className="session-notice" data-tone="warning">
      <AlertTriangle aria-hidden />
      <div className="session-notice-text">
        <p id={title} className="session-notice-title">
          PATH wasn't read again
        </p>
        <p>{reads.message}</p>
        <p>
          Runbooks keeps the PATH it had, so scripts and checks may not find a tool installed since.
          To read PATH again, SHELL must name a login shell that is installed, and in a terminal{" "}
          <code>$SHELL -ilc env</code> must finish soon and print your environment, PATH among it,
          without much else: the reason above says which of these failed. Runbooks reads PATH again
          each time its window comes to the front, and before each Prerequisites check.
        </p>
      </div>
      <Dismiss onDismiss={() => control.dismiss(reads.failure)} />
    </div>
  )
}
