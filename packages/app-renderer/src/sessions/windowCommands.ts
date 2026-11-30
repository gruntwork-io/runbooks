/**
 * The window commands the sessions package runs (`WINDOW_COMMANDS`):
 * "switchSession" opens the Sessions dialog (`switchSession`),
 * "renameSession" the session's name as a field (`renameSession`), and
 * "resetSession" starts the shown session's runbook over, asking first
 * while a script runs in it (`resetSession`). Each asks the
 * window whose commands they are (`CommandWindow.sessions`), and no other.
 * Main sends them from File > Switch Session…, Rename Session… and Reset
 * Session (packages/app-main/src/sessions/menu.ts), and the window runs
 * them by id (`WindowCommands.run`). The Header menu lists them in its
 * Session section, as today's does (web/src/components/layout/Header.tsx),
 * in its words, and the palette doesn't. A rename and a reset need a runbook open, so with
 * none they are disabled, and the menus run neither.
 *
 * Close Runbook closes the session the window shows (`closeRunbook`), as
 * File > Close Runbook does in main. The Header menu lists it last in its
 * Session section, disabled with no runbook open, and the palette under
 * Runbook while one is, with File > Close Runbook's shortcut, as today's
 * do (CommandPalette.tsx).
 */
import { History, Pencil, RotateCcw, X } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"
import { shortcutOf } from "../palette/shortcut.ts"

export const sessionCommands: CommandSource = ({ sessions, navigation }) => {
  // A runbook is open while it publishes its places, as find's commands have it.
  const noRunbook = navigation === undefined
  return [
    {
      _tag: "Action",
      id: "switchSession",
      group: "Runbook",
      label: "Switch Session…",
      icon: History,
      unlisted: true,
      headerMenu: "Session",
      run: sessions.switchSession,
    },
    {
      _tag: "Action",
      id: "renameSession",
      group: "Runbook",
      label: "Rename Session",
      icon: Pencil,
      unlisted: true,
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
      unlisted: true,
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
      headerMenu: "Session",
      disabled: noRunbook,
      run: sessions.closeRunbook,
    },
  ]
}
