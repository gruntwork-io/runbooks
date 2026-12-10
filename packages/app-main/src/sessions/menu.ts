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
    item: { id: "reset-session", label: "Reset Session" },
  },
]
