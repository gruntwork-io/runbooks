import { Effect, Stream } from "effect"
import { AlertTriangle } from "lucide-react"
import { useEffect, useId, useSyncExternalStore } from "react"
import type { EngineClient, LoginPathState } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"
import { Dismiss } from "../sessions/notices.tsx"
import { makeStore, type Store } from "../store.ts"
import { readPage, writePage } from "./pageStorage.ts"

export interface Dismissals {
  readonly get: () => number | undefined
  readonly set: (failure: number) => void
}

const DISMISSED_KEY = "runbooks.pathNotice.dismissed"

export const sessionDismissals = (): Dismissals => ({
  get: () => {
    const failure = Number(readPage(DISMISSED_KEY))
    return Number.isInteger(failure) && failure > 0 ? failure : undefined
  },
  set: (failure) => writePage(DISMISSED_KEY, String(failure)),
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
          Newly installed tools may not be found
        </p>
        <p>{reads.message}</p>
        <p>
          Until this works, scripts and checks use the PATH from before. Runbooks tries again each
          time you come back to this window.
        </p>
        <p>
          Runbooks uses the shell that SHELL names, so SHELL must be set and that shell installed.
          To test it, run <code>$SHELL -ilc env</code> in a terminal. It should finish quickly and
          print your environment.
        </p>
      </div>
      <Dismiss onDismiss={() => control.dismiss(reads.failure)} />
    </div>
  )
}
