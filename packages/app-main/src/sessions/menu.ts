import { type SavedSessionSummary, markedOneLine } from "@runbooks/core/protocol"
import { runbookNameOf } from "@runbooks/core/domain/system/recentSessions"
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
    item: { id: "reset-session", label: "Start New Session" },
  },
]

export interface RecentSessionsMenu {
  readonly recent: ReadonlyArray<SavedSessionSummary>
  readonly openRecent: (session: SavedSessionSummary) => void
}

export const NO_RECENT_SESSIONS: RecentSessionsMenu = { recent: [], openRecent: () => {} }

const recentLabel = (platform: NodeJS.Platform, session: SavedSessionSummary): string => {
  const title = session.title ?? runbookNameOf(session.path)
  const label = `${markedOneLine(title)} (${session.name})`
  return platform === "darwin" ? label : label.replaceAll("&", "&&")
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
            : recent.map((session) => ({
                label: recentLabel(platform, session),
                click: () => openRecent(session),
              })),
      },
    },
  ]
}
