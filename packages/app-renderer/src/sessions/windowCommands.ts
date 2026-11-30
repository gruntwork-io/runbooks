/**
 * The window commands the sessions package runs (`WINDOW_COMMANDS`):
 * "switchSession" opens the Sessions dialog (`switchSession`), and
 * "renameSession" the session's name as a field (`renameSession`). Main
 * sends them from File > Switch Session… and Rename Session…
 * (packages/app-main/src/sessions/menu.ts), and the window runs them by id
 * (`WindowCommands.run`). The palette doesn't list them.
 */
import { History, Pencil } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"
import { renameSession, switchSession } from "./requests.ts"

export const sessionCommands: CommandSource = () => [
  {
    _tag: "Action",
    id: "switchSession",
    group: "Runbook",
    label: "Switch Session…",
    icon: History,
    unlisted: true,
    run: switchSession,
  },
  {
    _tag: "Action",
    id: "renameSession",
    group: "Runbook",
    label: "Rename Session…",
    icon: Pencil,
    unlisted: true,
    run: renameSession,
  },
]
