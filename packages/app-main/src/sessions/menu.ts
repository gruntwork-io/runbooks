import { type SavedSessionSummary, markedOneLine } from "@runbooks/core/protocol"
import { listedNameOf } from "@runbooks/core/domain/system/recentSessions"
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
    item: { id: "rename-session", label: "Rename Session" },
  },
  {
    menu: "File",
    section: "session",
    command: "resetSession",
    item: { id: "reset-session", label: "Start New Session" },
  },
]

export interface RecentSessionsMenu {
  readonly recent: ReadonlyArray<SavedSessionSummary>
  readonly openRecent: (session: SavedSessionSummary) => void
}

export const NO_RECENT_SESSIONS: RecentSessionsMenu = { recent: [], openRecent: () => {} }

const recentLabels = (platform: NodeJS.Platform, recent: ReadonlyArray<SavedSessionSummary>) => {
  const shown = recent.map((session) => {
    const { name, folder } = listedNameOf(session)
    return {
      name: markedOneLine(name),
      folder: markedOneLine(folder ?? name),
      session,
    }
  })
  return shown.map(({ name, folder, session }) => {
    const namesake =
      folder !== name && shown.some((other) => other.name === name && other.folder !== folder)
    const label = `${name}${namesake ? ` (${folder})` : ""} (${session.name})`
    return { session, label: platform === "darwin" ? label : label.replaceAll("&", "&&") }
  })
}

export function recentSessionsMenu(
  platform: NodeJS.Platform,
  { recent, openRecent }: RecentSessionsMenu,
): MenuEntry[] {
  return [
    {
      menu: "File",
      section: "open",
      item: {
        id: "open-recent",
        label: "Open Recent",
        submenu:
          recent.length === 0
            ? [{ label: "No Recent Sessions", enabled: false }]
            : recentLabels(platform, recent).map(({ session, label }) => ({
                label,
                click: () => openRecent(session),
              })),
      },
    },
  ]
}
