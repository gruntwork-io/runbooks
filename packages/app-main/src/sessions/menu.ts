/**
 * The sessions package's menu entries: File's Switch Session…, Rename
 * Session… and Reset Session, with today's ids and places
 * (electron/main/menu.ts). The window runs each (`command`):
 * packages/app-renderer/src/sessions/windowCommands.ts.
 */
import type { MenuEntry } from "../system/menu.ts"

export const SESSIONS_MENU: ReadonlyArray<MenuEntry> = [
  {
    menu: "File",
    section: "session",
    command: "switchSession",
    item: { id: "switch-session", label: "Switch Session…" },
  },
  {
    menu: "File",
    section: "session",
    command: "renameSession",
    item: { id: "rename-session", label: "Rename Session…" },
  },
  {
    menu: "File",
    section: "session",
    command: "resetSession",
    // No accelerator, as today's: it starts over what the runbook's blocks have done.
    item: { id: "reset-session", label: "Reset Session" },
  },
]
