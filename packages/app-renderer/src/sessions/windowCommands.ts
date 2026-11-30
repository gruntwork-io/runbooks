/**
 * The window commands the sessions package runs (`WINDOW_COMMANDS`):
 * "switchSession" opens the Sessions dialog (`switchSession`),
 * "renameSession" the session's name as a field (`renameSession`), and
 * "resetSession" starts the shown session's runbook over, asking first
 * while a script runs in it (`resetSession`). Each asks the
 * window whose commands they are (`CommandWindow.sessions`), and no other.
 * Main sends them from File > Switch Session…, Rename Session… and Reset
 * Session (packages/app-main/src/sessions/menu.ts), and the window runs
 * them by id (`WindowCommands.run`). The palette doesn't list them.
 */
import { History, Pencil, RotateCcw } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"

export const sessionCommands: CommandSource = ({ sessions }) => [
  {
    _tag: "Action",
    id: "switchSession",
    group: "Runbook",
    label: "Switch Session…",
    icon: History,
    unlisted: true,
    run: sessions.switchSession,
  },
  {
    _tag: "Action",
    id: "renameSession",
    group: "Runbook",
    label: "Rename Session…",
    icon: Pencil,
    unlisted: true,
    run: sessions.renameSession,
  },
  {
    _tag: "Action",
    id: "resetSession",
    group: "Runbook",
    label: "Reset Session",
    icon: RotateCcw,
    unlisted: true,
    run: sessions.resetSession,
  },
]
