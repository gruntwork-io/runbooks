import {
  AlertTriangle,
  CheckCircle,
  CircleMinus,
  Clock,
  Loader2,
  type LucideIcon,
  XCircle,
} from "lucide-react"
import type { BlockStatus } from "@runbooks/core/protocol"

export type Look = "notRun" | "running" | "done" | "warning" | "failed" | "stopped"

export type StepLook = Look | "changesWait"

export const SIGN_OF: Readonly<Record<Exclude<StepLook, "notRun">, LucideIcon>> = {
  running: Loader2,
  done: CheckCircle,
  warning: AlertTriangle,
  failed: XCircle,
  stopped: CircleMinus,
  changesWait: Clock,
}

export function stepLookOf(status: BlockStatus | undefined, waits: boolean): StepLook {
  const look = lookOf(status)
  return waits && look === "done" ? "changesWait" : look
}

export function lookOf(status: BlockStatus | undefined): Look {
  switch (status?._tag) {
    case undefined:
    case "Idle":
    case "Blocked":
    case "NeedsInput":
      return "notRun"
    case "Running":
      return "running"
    case "Done":
      return status.outcome === "success" || status.optional === true ? "done" : "warning"
    case "Failed":
      return status.error._tag === "TaskCancelled" ? "stopped" : "failed"
    case "Misconfigured":
      return "failed"
    default: {
      const unhandled: never = status
      throw new Error(`The window has no look for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}
