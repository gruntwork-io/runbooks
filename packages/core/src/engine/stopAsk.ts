import type { BlockSummary } from "./protocol.ts"

export function scriptRunningIn(blocks: ReadonlyArray<BlockSummary>): boolean {
  return blocks.some((block) => {
    switch (block.class) {
      case "display":
        return false
      case "form":
      case "task":
      case "credential":
        return block.status._tag === "Running"
    }
  })
}

export type ScriptCheck = "none" | "running" | "unknown"

export type StopCheck = Exclude<ScriptCheck, "none">

export const stopAsk = (switchingTo: string | undefined, check: StopCheck) => {
  const stops =
    switchingTo === undefined
      ? "Starting the runbook over stops"
      : `Switching to ${switchingTo} stops`
  return {
    title: check === "running" ? "Stop the running script?" : "Stop a script that may be running?",
    detail:
      check === "running"
        ? `A script is still running. ${stops} it.`
        : `Runbooks couldn't check whether a script is running. ${stops} one that is.`,
    keep: "Keep running",
    stop: switchingTo === undefined ? "Stop and start over" : "Stop and switch",
  }
}
