/**
 * The sessions package's menu entries: File's Switch Session… and Rename
 * Session…, with today's ids (electron/main/menu.ts). The window runs
 * each (`command`): packages/app-renderer/src/sessions/windowCommands.ts.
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
]
