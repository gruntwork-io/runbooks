/**
 * Every package's menu entries on a platform: the one list the application
 * menu is built from (`serveApplicationMenu`), and that menu.test.ts
 * checks against today's menu. A package with menu items adds its entries
 * here.
 *
 * Only `import type` from electron, so bun tests it.
 */
import { SESSIONS_MENU } from "../sessions/menu.ts"
import { type CliActions, cliMenu } from "./cliInstallDialogs.ts"
import { customCaMenu } from "./customCaChoice.ts"
import type { MenuEntry } from "./menu.ts"
import { type SystemActions, systemMenu } from "./systemMenu.ts"

/** What the items main runs do: the system package's and the CLI's. */
export type MenuActions = SystemActions & CliActions

/** Every package's entries on `platform`, the system package's first. */
export function menuEntries(platform: NodeJS.Platform, actions: MenuActions): MenuEntry[] {
  return [
    ...systemMenu(platform, actions),
    ...SESSIONS_MENU,
    ...customCaMenu(platform),
    ...cliMenu(platform, actions),
  ]
}
