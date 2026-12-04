/**
 * Forget trust in this runbook and its saved sessions: asks the engine to
 * forget that the person trusts the shown session's runbook until it
 * changes, and the trust each saved session of it keeps (`ForgetTrust`).
 * The palette lists it under Runbook, and the window runs it, only while
 * the shown session's trust is that choice (`TrustState.remembered`). The
 * session stays trusted while it is open; the next one asks.
 */
import { Effect } from "effect"
import { ShieldOff } from "lucide-react"
import type { LiveStore } from "./live.ts"
import type { CommandSource } from "./palette/commands.ts"

/** The shown session's trust, which the window publishes while it shows the session (`usePublished`). */
export interface SessionTrust {
  /** The session as the window follows it: its trust now. */
  readonly live: LiveStore
  /** Asks the engine to forget the runbook's trust (`Following.forgetTrust`). */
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
      label: "Forget trust in this runbook and its saved sessions",
      icon: ShieldOff,
      keywords: ["trust until it changes", "remembered", "ask again"],
      unlisted: !remembered,
      disabled: !remembered,
      run: () => {
        if (trust !== undefined) Effect.runFork(trust.forget())
      },
    },
  ]
}
