import { Effect } from "effect"
import { AlertTriangle } from "lucide-react"
import { useEffect, useId, useSyncExternalStore } from "react"
import type { EngineClient, LaunchNotice } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"
import { Dismiss } from "../sessions/notices.tsx"
import { makeStore, type Store } from "../store.ts"

export interface FirstLaunchNoticeControl {
  readonly view: Store<LaunchNotice | null>
  readonly dismiss: () => void
  /** Never stopped: StrictMode runs effects twice in dev, and main gives the notice once. */
  readonly start: () => void
}

export function firstLaunchNoticeOf(engine: EngineClient): FirstLaunchNoticeControl {
  const view = makeStore<LaunchNotice | null>(null)
  let asked = false
  return {
    view,
    dismiss: () => view.set(null),
    start: () => {
      if (asked) return
      asked = true
      Effect.runFork(
        engine.TakeLaunchNotice().pipe(
          Effect.flatMap((notice) => Effect.sync(() => view.set(notice))),
          catchUnlessInterrupted(() => Effect.void),
        ),
      )
    },
  }
}

export function FirstLaunchNotice({ control }: { readonly control: FirstLaunchNoticeControl }) {
  useEffect(() => control.start(), [control])
  const notice = useSyncExternalStore(control.view.subscribe, control.view.get)
  const title = useId()
  if (notice === null) return null
  return (
    <div role="alert" aria-labelledby={title} className="session-notice" data-tone="error">
      <AlertTriangle aria-hidden />
      <div className="session-notice-text">
        <p id={title} className="session-notice-title">
          {notice.message}
        </p>
        {notice.detail.split("\n").map((line, place) => (
          <p key={place}>{line}</p>
        ))}
      </div>
      <Dismiss onDismiss={control.dismiss} />
    </div>
  )
}
