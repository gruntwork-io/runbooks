import { Effect, Stream } from "effect"
import { AlertTriangle } from "lucide-react"
import { useEffect, useId, useSyncExternalStore } from "react"
import type { EngineClient, LoginPathState } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"
import { Dismiss } from "../sessions/notices.tsx"
import { makeStore, type Store } from "../store.ts"

export interface Dismissals {
  readonly get: () => number | undefined
  readonly set: (failure: number) => void
}

const DISMISSED_KEY = "runbooks.pathNotice.dismissed"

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
      /* sessionStorage can refuse a write: a reload then shows the notice again. */
    }
  },
})

export interface PathNoticeView {
  readonly reads: LoginPathState | undefined
  readonly dismissed: number | undefined
}

export interface PathNoticeControl {
  readonly view: Store<PathNoticeView>
  readonly dismiss: (failure: number) => void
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
