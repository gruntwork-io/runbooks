import { Copy, Folder, History, Pencil, RefreshCw, RotateCcw, X } from "lucide-react"
import type { Action, CommandSource } from "../palette/commands.ts"
import { shortcutOf } from "../palette/shortcut.ts"
import { sendAppCommand } from "../system/commands.ts"
import type { SessionAction } from "./requests.ts"

export const sessionCommands: CommandSource = ({ engine, sessions, navigation, sessionFolder }) => {
  const noRunbook = navigation === undefined
  const onSession = (
    id: string,
    label: string,
    icon: Action["icon"],
    action: SessionAction,
  ): Action => ({
    _tag: "Action",
    id,
    group: "Runbook",
    label,
    icon,
    unlisted: noRunbook,
    disabled: noRunbook,
    run: () => sessions.actOnSession(action),
  })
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
      label: "Start New Session",
      icon: RotateCcw,
      keywords: ["reset", "reset session"],
      unlisted: noRunbook,
      headerMenu: "Session",
      disabled: noRunbook,
      run: sessions.resetSession,
    },
    onSession("copySessionName", "Copy Session Name", Copy, "copyName"),
    onSession("openSessionFolder", "Open Session Folder", Folder, "openFolder"),
    {
      ...onSession("copySessionFolder", "Copy Session Folder Path", Copy, "copyFolder"),
      disabled: noRunbook || sessionFolder === undefined,
    },
    onSession("copyRunbookPath", "Copy Runbook Path", Copy, "copyRunbook"),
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
