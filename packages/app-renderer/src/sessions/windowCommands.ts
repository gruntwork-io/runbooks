import { History, Pencil, RefreshCw, RotateCcw, X } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"
import { shortcutOf } from "../palette/shortcut.ts"
import { sendAppCommand } from "../system/commands.ts"

export const sessionCommands: CommandSource = ({ engine, sessions, navigation }) => {
  const noRunbook = navigation === undefined
  return [
    {
      _tag: "Action",
      id: "reloadRunbook",
      group: "Runbook",
      label: "Reload",
      icon: RefreshCw,
      keywords: ["refresh"],
      shortcut: shortcutOf("R"),
      unlisted: noRunbook,
      headerMenu: "Runbook",
      disabled: noRunbook,
      run: () => sendAppCommand(engine, "reloadRunbook"),
    },
    {
      _tag: "Action",
      id: "switchSession",
      group: "Runbook",
      label: "Switch Session…",
      icon: History,
      headerMenu: "Session",
      run: sessions.switchSession,
    },
    {
      _tag: "Action",
      id: "renameSession",
      group: "Runbook",
      label: "Rename Session",
      icon: Pencil,
      unlisted: noRunbook,
      headerMenu: "Session",
      disabled: noRunbook,
      run: sessions.renameSession,
    },
    {
      _tag: "Action",
      id: "resetSession",
      group: "Runbook",
      label: "Reset Session",
      icon: RotateCcw,
      unlisted: noRunbook,
      headerMenu: "Session",
      disabled: noRunbook,
      run: sessions.resetSession,
    },
    {
      _tag: "Action",
      id: "closeRunbook",
      group: "Runbook",
      label: "Close Runbook",
      icon: X,
      shortcut: shortcutOf("W", { shift: true }),
      unlisted: noRunbook,
      headerMenu: "Runbook",
      disabled: noRunbook,
      run: () => sendAppCommand(engine, "closeRunbook"),
    },
  ]
}
