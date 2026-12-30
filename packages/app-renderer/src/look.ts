import {
  AlertTriangle,
  CheckCircle,
  CircleMinus,
  Loader2,
  type LucideIcon,
  XCircle,
} from "lucide-react"
import type { BlockStatus } from "@runbooks/core/protocol"

export type Look = "notRun" | "running" | "done" | "warning" | "failed" | "stopped"

export const SIGN_OF: Readonly<Record<Exclude<Look, "notRun">, LucideIcon>> = {
  running: Loader2,
  done: CheckCircle,
  warning: AlertTriangle,
  failed: XCircle,
  stopped: CircleMinus,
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
