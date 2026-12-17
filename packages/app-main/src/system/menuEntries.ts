import {
  NO_RECENT_SESSIONS,
  type RecentSessionsMenu,
  recentSessionsMenu,
  SESSIONS_MENU,
} from "../sessions/menu.ts"
import { type CliActions, cliMenu } from "./cliInstallDialogs.ts"
import { customCaMenu } from "./customCaChoice.ts"
import type { MenuEntry } from "./menu.ts"
import { type SystemActions, systemMenu } from "./systemMenu.ts"

export type MenuActions = SystemActions & CliActions

export function menuEntries(
  platform: NodeJS.Platform,
  actions: MenuActions,
  recent: RecentSessionsMenu = NO_RECENT_SESSIONS,
): MenuEntry[] {
  return [
    ...systemMenu(platform, actions),
    ...recentSessionsMenu(platform, recent),
    ...SESSIONS_MENU,
    ...customCaMenu(platform),
    ...cliMenu(platform, actions),
  ]
}
