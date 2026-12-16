import type { BlockSummary } from "../../engine/protocol.ts"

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

export const stopAsk = (switchingTo: string | undefined) => ({
  title: "Stop the running script?",
  detail:
    switchingTo === undefined
      ? "A script is still running. Starting the runbook over stops it."
      : `A script is still running. Switching to ${switchingTo} stops it.`,
  keep: "Keep running",
  stop: switchingTo === undefined ? "Stop and start over" : "Stop and switch",
})
