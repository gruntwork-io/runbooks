/**
 * The application menu, as one list of entries. Each package that has a
 * menu item exports its entries, and main.ts collects every package's
 * list into the one `applicationMenu` builds the menu bar from. An entry
 * names its menu and its section there; adding one changes no code here.
 *
 * The bar's menus and each menu's sections are closed sets, in the order
 * the bar shows them: a separator goes between two sections that hold
 * items, and a menu with none is left out. Within a section, entries keep
 * the order of the list main.ts collects.
 *
 * Only `import type` from electron, so bun tests it.
 */
import type { MenuItemConstructorOptions } from "electron"

/** The menu bar's menus, in order. `app` is macOS's menu named for the app; other platforms have none. */
export const MENUS = ["app", "File", "Edit", "View", "Window", "Help"] as const
export type MenuName = (typeof MENUS)[number]

/** Each menu's sections, in order. */
export const SECTIONS = {
  app: ["about", "settings", "cli", "services", "hide", "quit"],
  File: ["open", "session", "close", "window"],
  Edit: ["history", "clipboard", "select", "find"],
  View: ["palette", "reload", "zoom", "screen"],
  Window: ["arrange", "front", "windows"],
  Help: ["links", "settings", "cli"],
} as const satisfies Record<MenuName, ReadonlyArray<string>>

/** One item of the menu bar: where it goes, and the item Electron builds. */
export type MenuEntry = {
  readonly [M in MenuName]: {
    readonly menu: M
    readonly section: (typeof SECTIONS)[M][number]
    readonly item: MenuItemConstructorOptions
  }
}[MenuName]

/** The menus' labels, but the app menu's, which is the app's name. */
type Labelled = Exclude<MenuName, "app">

/**
 * The menu bar's template: each menu that has entries, in `MENUS` order,
 * its entries by section in `SECTIONS` order, with a separator between two
 * sections. The app menu takes `appName` as its label.
 */
export function applicationMenu(
  entries: ReadonlyArray<MenuEntry>,
  appName: string,
): MenuItemConstructorOptions[] {
  return MENUS.flatMap((menu) => {
    const sections: ReadonlyArray<string> = SECTIONS[menu]
    const items = sections
      .map((section) =>
        entries.filter((e) => e.menu === menu && e.section === section).map((e) => e.item),
      )
      .filter((section) => section.length > 0)
      .flatMap((section, index) =>
        index === 0 ? section : [{ type: "separator" } as const, ...section],
      )
    if (items.length === 0) return []
    return [{ label: menu === "app" ? appName : (menu satisfies Labelled), submenu: items }]
  })
}
