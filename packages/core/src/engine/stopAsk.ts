import type { BlockSummary } from "./protocol.ts"

export function scriptsRunningIn(blocks: ReadonlyArray<BlockSummary>): number {
  return blocks.filter((block) => {
    switch (block.class) {
      case "display":
      case "form":
      case "credential":
        return false
      case "task":
        return block.status._tag === "Running"
    }
  }).length
}

export type ScriptCheck = number | "unknown"

export type Stopping = "switch" | "start new" | "close" | "open" | "quit" | "restart"

export interface StopAsk {
  readonly title: string
  readonly detail: string
  readonly keep: string
  readonly stop: string
}

const WORDS: Readonly<Record<Stopping, { readonly doing: string; readonly stop: string }>> = {
  switch: { doing: "Switching sessions", stop: "Stop and switch" },
  "start new": { doing: "Starting a new session", stop: "Stop and start new session" },
  close: { doing: "Closing the runbook", stop: "Stop and close" },
  open: { doing: "Opening another runbook", stop: "Stop and open" },
  quit: { doing: "Closing Runbooks", stop: "Stop and close" },
  restart: { doing: "Restarting Runbooks", stop: "Stop and restart" },
}

const running = (check: ScriptCheck, doing: string) => {
  if (check === "unknown")
    return {
      title: "Stop a script that may be running?",
      detail: `Runbooks couldn't check whether a script is running. ${doing} stops one that is.`,
    }
  return check === 1
    ? {
        title: "Stop the running script?",
        detail: `A script is still running. ${doing} stops it.`,
      }
    : {
        title: "Stop the running scripts?",
        detail: `${check} scripts are still running. ${doing} stops them.`,
      }
}

export const stopAsk = (stopping: Stopping, check: ScriptCheck): StopAsk | undefined => {
  if (check === 0) return undefined
  const { doing, stop } = WORDS[stopping]
  return { ...running(check, doing), keep: "Keep running", stop }
}
