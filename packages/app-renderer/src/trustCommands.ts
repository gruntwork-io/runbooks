import { Effect } from "effect"
import { ShieldOff } from "lucide-react"
import type { LiveStore } from "./live.ts"
import type { CommandSource } from "./palette/commands.ts"

export interface SessionTrust {
  readonly live: LiveStore
  readonly forget: () => Effect.Effect<void>
}

export const trustCommands: CommandSource = ({ trust }) => {
  const state = trust?.live.get().trust
  const remembered = state?.trusted === true && state.remembered === true
  return [
    {
      _tag: "Action",
      id: "forgetTrust",
      group: "Runbook",
      label: "Stop Trusting This Runbook",
      hint: "This session stays trusted",
      icon: ShieldOff,
      keywords: [
        "trust until it changes",
        "remembered",
        "ask again",
        "forget",
        "forget trust in this runbook and its saved sessions",
      ],
      unlisted: !remembered,
      disabled: !remembered,
      run: () => {
        if (trust !== undefined) Effect.runFork(trust.forget())
      },
    },
  ]
}
