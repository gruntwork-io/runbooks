/** It imports nothing from electron, so bun tests it. */
import { SESSIONS_MENU } from "../sessions/menu.ts"
import { type CliActions, cliMenu } from "./cliInstallDialogs.ts"
import { customCaMenu } from "./customCaChoice.ts"
import type { MenuEntry } from "./menu.ts"
import { type SystemActions, systemMenu } from "./systemMenu.ts"

export type MenuActions = SystemActions & CliActions

export function menuEntries(platform: NodeJS.Platform, actions: MenuActions): MenuEntry[] {
  return [
    ...systemMenu(platform, actions),
    ...SESSIONS_MENU,
    ...customCaMenu(platform),
    ...cliMenu(platform, actions),
  ]
}
