import { Effect } from "effect"
import { useSyncExternalStore } from "react"
import type { RpcClientError } from "effect/rpc"
import type { AppCommand, EngineClient, Forbidden, LaunchNotice } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, clientErrorText, defectText } from "../defect.ts"
import { makeStore, type Store } from "../store.ts"
import { CannotOpenDialog } from "./cannotOpen.tsx"

export interface LaunchNoticeControl {
  readonly view: Store<LaunchNotice | null>
  /** Main keeps the notice until it is closed, so asking again is safe. */
  readonly ask: () => void
  readonly close: () => void
  readonly retry: () => void
}

const why = (error: Forbidden | RpcClientError.RpcClientError): string =>
  error._tag === "Forbidden"
    ? `the engine refused ${error.command} from this window.`
    : clientErrorText(error)

export function launchNoticeOf(engine: EngineClient, beforeShow: () => void): LaunchNoticeControl {
  const view = makeStore<LaunchNotice | null>(null)
  const show = (notice: LaunchNotice | null) => {
    if (notice !== null && view.get() === null) beforeShow()
    view.set(notice)
  }
  const send = (command: AppCommand, failed: (message: string) => void) => {
    Effect.runFork(
      engine.SendAppCommand({ command }).pipe(
        Effect.catch((error) => Effect.sync(() => failed(why(error)))),
        catchUnlessInterrupted((cause) => Effect.sync(() => failed(defectText(cause)))),
      ),
    )
  }
  return {
    view,
    ask: () => {
      Effect.runFork(
        engine.GetLaunchNotice().pipe(
          Effect.flatMap((notice) => Effect.sync(() => show(notice))),
          catchUnlessInterrupted(() => Effect.void),
        ),
      )
    },
    close: () => {
      view.set(null)
      send("closeLaunchNotice", () => {})
    },
    retry: () => {
      const notice = view.get()
      if (notice?._tag !== "NotOpened" || notice.retry !== "offered") return
      view.set({ ...notice, retry: "running" })
      send("retryLaunch", (message) => view.set({ ...notice, reason: { _tag: "Failed", message } }))
    },
  }
}

export function LaunchNoticeDialog({ control }: { readonly control: LaunchNoticeControl }) {
  const notice = useSyncExternalStore(control.view.subscribe, control.view.get)
  return <CannotOpenDialog notice={notice} onClose={control.close} onRetry={control.retry} />
}
