/**
 * The application menu, as one list of entries. Each package that has a
 * menu item exports its entries, and `menuEntries` collects every
 * package's list into the one `applicationMenu` builds the menu bar from.
 * An entry names its menu and its section there; adding one changes no
 * code here.
 *
 * An item main runs has its own `click`. An item the window runs names
 * its window command instead (`command`, one of the protocol's
 * `WINDOW_COMMANDS`), and clicking it sends that id to the page
 * (`SendWindowCommand`): the command palette names the same action by the
 * same id.
 *
 * The bar's menus and each menu's sections are closed sets, in the order
 * the bar shows them, and each menu's sections are in groups: a separator
 * goes between two groups that hold items, none between the sections of
 * one group, and a menu with none is left out. Within a section, entries
 * keep the order of the list `menuEntries` collects.
 *
 * Only `import type` from electron, so bun tests it.
 */
import type { MenuItemConstructorOptions } from "electron"
import type { WindowCommand } from "@runbooks/core/protocol"

/** The menu bar's menus, in order. `app` is macOS's menu named for the app; other platforms have none. */
export const MENUS = ["app", "File", "Edit", "View", "Window", "Help"] as const
export type MenuName = (typeof MENUS)[number]

/**
 * Each menu's sections, in order, in groups. File's Close Runbook runs on
 * from the session items with no separator, as today's.
 */
export const SECTIONS = {
  app: [["about"], ["settings"], ["cli"], ["services"], ["hide"], ["quit"]],
  File: [["open"], ["session", "close"], ["window"]],
  Edit: [["history"], ["clipboard"], ["select"], ["find"]],
  View: [["palette"], ["reload"], ["zoom"], ["screen"]],
  Window: [["arrange"], ["front"], ["windows"]],
  Help: [["links"], ["settings"], ["cli"]],
} as const satisfies Record<MenuName, ReadonlyArray<ReadonlyArray<string>>>

/** What an item does: its own `click`, or the window command it sends the page. */
type Action =
  | { readonly item: MenuItemConstructorOptions; readonly command?: undefined }
  | {
      readonly item: Omit<MenuItemConstructorOptions, "click" | "role" | "submenu" | "type">
      readonly command: WindowCommand
    }

/** One item of the menu bar: where it goes, and the item Electron builds. */
export type MenuEntry = {
  readonly [M in MenuName]: {
    readonly menu: M
    readonly section: (typeof SECTIONS)[M][number][number]
  } & Action
}[MenuName]

/** The item Electron builds for `entry`: one with a command sends it with `send`. */
const itemOf = (
  entry: MenuEntry,
  send: (command: WindowCommand) => void,
): MenuItemConstructorOptions => {
  const { command } = entry
  return command === undefined ? entry.item : { ...entry.item, click: () => send(command) }
}

/** The menus' labels, but the app menu's, which is the app's name. */
type Labelled = Exclude<MenuName, "app">

/**
 * The menu bar's template: each menu that has entries, in `MENUS` order,
 * its entries by section in `SECTIONS` order, with a separator between two
 * groups. The app menu takes `appName` as its label. An entry's window
 * command goes to `send`.
 */
export function applicationMenu(
  entries: ReadonlyArray<MenuEntry>,
  appName: string,
  send: (command: WindowCommand) => void,
): MenuItemConstructorOptions[] {
  return MENUS.flatMap((menu) => {
    const groups: ReadonlyArray<ReadonlyArray<string>> = SECTIONS[menu]
    const items = groups
      .map((group) =>
        group.flatMap((section) =>
          entries
            .filter((e) => e.menu === menu && e.section === section)
            .map((e) => itemOf(e, send)),
        ),
      )
      .filter((group) => group.length > 0)
      .flatMap((group, index) => (index === 0 ? group : [{ type: "separator" } as const, ...group]))
    if (items.length === 0) return []
    return [{ label: menu === "app" ? appName : (menu satisfies Labelled), submenu: items }]
  })
}
