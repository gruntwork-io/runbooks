import { Effect, Queue } from "effect"
import type { LaunchNotice } from "@runbooks/core/protocol"
import type { FirstLaunch } from "@runbooks/core/domain/system/firstLaunch"
import { type Launch, type LaunchBox, MAX_WAITING_LAUNCHES, waitToOpen } from "./launch.ts"

export type NotOpenedNotice = Extract<LaunchNotice, { readonly _tag: "NotOpened" }>

export interface Failure {
  readonly notice: NotOpenedNotice
  /** What the system's box says, for a window whose page can't load. */
  readonly box: LaunchBox
}

export interface LaunchNotices {
  readonly service: FirstLaunch["Service"]
  /** One item while the window hasn't been told of the last change. */
  readonly changes: Queue.Dequeue<void>
  readonly failed: (launch: Launch, failure: Failure) => void
  readonly opened: (launch: Launch, runbook: string, box: LaunchBox | undefined) => void
  readonly close: () => void
  readonly retry: () => void
  readonly noPage: () => void
}

interface Shown {
  readonly launch: Launch
  readonly failure: Failure
  /** The number of the retry that is running. */
  readonly retrying?: number
}

export function makeLaunchNotices({
  later,
  log,
  box,
}: {
  readonly later: Queue.Enqueue<Launch>
  readonly log: (line: string) => void
  readonly box: (box: LaunchBox) => void
}): LaunchNotices {
  const changes = Effect.runSync(Queue.sliding<void>(1))
  const changed = () => void Queue.offerUnsafe(changes, undefined)
  // Only here is a launch kept: its URL can hold a secret.
  let shown: Shown | Exclude<LaunchNotice, NotOpenedNotice> | undefined
  let others = 0
  let retries = 0
  let pageless = false

  const failureShown = () => (shown !== undefined && "failure" in shown ? shown : undefined)
  const noticeNow = (): LaunchNotice | null => {
    if (shown === undefined) return null
    return "failure" in shown ? shown.failure.notice : shown
  }
  const retryingAs = (failure: Failure, retry: NotOpenedNotice["retry"]): Failure => ({
    ...failure,
    notice: { ...failure.notice, retry },
  })

  return {
    service: {
      // A page that asks has loaded, though an earlier load of it was cut short by a reload.
      notice: Effect.sync(() => {
        pageless = false
        return noticeNow()
      }),
    },
    changes,
    failed: (launch, failure) => {
      if (pageless) return box(failure.box)
      const current = failureShown()
      const retried = launch.retryOf !== undefined
      if (retried && current?.retrying === launch.retryOf) {
        shown = { launch: current.launch, failure }
        return changed()
      }
      // Its dialog was closed while it ran, so it opens again.
      if (retried && current === undefined) {
        if (shown !== undefined && "_tag" in shown && shown._tag === "OthersNotOpened")
          others = shown.count
        shown = { launch, failure }
        return changed()
      }
      if (shown !== undefined) {
        others += 1
        return
      }
      shown = { launch, failure }
      changed()
    },
    opened: (launch, runbook, openedBox) => {
      if (pageless) {
        if (openedBox !== undefined) box(openedBox)
        return
      }
      const files = launch.dropped?.files ?? 1
      const first: LaunchNotice | undefined =
        files > 1 && launch.retryOf === undefined
          ? { _tag: "OpenedFirst", files, runbook }
          : undefined
      if (shown === undefined && first === undefined) return
      shown = first
      others = 0
      changed()
    },
    close: () => {
      if (shown === undefined) return
      shown = others > 0 ? { _tag: "OthersNotOpened", count: others } : undefined
      others = 0
      changed()
    },
    retry: () => {
      const current = failureShown()
      if (current === undefined || current.failure.notice.retry !== "offered") return
      const retrying = ++retries
      const { source } = current.launch
      const again: Launch = {
        ...current.launch,
        ...(source === undefined ? {} : { argument: source }),
        retryOf: retrying,
      }
      if (waitToOpen(later, again, log))
        shown = { ...current, failure: retryingAs(current.failure, "running"), retrying }
      else
        shown = {
          launch: current.launch,
          failure: {
            ...current.failure,
            notice: {
              ...current.failure.notice,
              reason: {
                _tag: "Failed",
                message: `${MAX_WAITING_LAUNCHES} launches already wait to open.`,
              },
            },
          },
        }
      changed()
    },
    noPage: () => {
      pageless = true
      const current = failureShown()
      if (current !== undefined) box(current.failure.box)
      shown = undefined
    },
  }
}
