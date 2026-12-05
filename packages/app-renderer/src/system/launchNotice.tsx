/**
 * Why the runbook the app's own launch named did not open, which main
 * found before it served the window (`TakeLaunchNotice`): at the top of
 * the window's pane, over the welcome screen the window shows then, as the
 * PATH notice is drawn (pathNotice.tsx). It says it in the words main's
 * box gives a later launch's (packages/app-main/src/launch.ts `noticeOf`),
 * its message the heading and each line of its detail a line, in today's
 * colors for a runbook that couldn't open
 * (web/src/components/layout/RunbookOpenError.tsx), until the person
 * dismisses it. The welcome screen under it opens another.
 *
 * - Main gives it once, so the page asks once: React draws the window
 *   twice in development, and an ask cut short would lose it. A page main
 *   reloads, as for a later launch's runbook, asks and gets none.
 * - When the ask fails, the window says nothing: main's log has the line.
 */
import { Effect } from "effect"
import { AlertTriangle } from "lucide-react"
import { useEffect, useId, useSyncExternalStore } from "react"
import type { EngineClient, LaunchNotice } from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "../defect.ts"
import { Dismiss } from "../sessions/notices.tsx"
import { makeStore, type Store } from "../store.ts"

export interface FirstLaunchNoticeControl {
  /** What main gave, until the person dismisses it: `null` before main answers, and after. */
  readonly view: Store<LaunchNotice | null>
  readonly dismiss: () => void
  /** Asks main, the first time it is called, and never stops the ask. */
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

/** The notice, once main gave one, until the person dismisses it. */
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
          // The detail's lines don't move, so a place names one.
          <p key={place}>{line}</p>
        ))}
      </div>
      <Dismiss onDismiss={control.dismiss} />
    </div>
  )
}
