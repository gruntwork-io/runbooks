/** Only `import type` from electron, so bun tests it. */
import type { MenuItemConstructorOptions } from "electron"
import type { WindowCommand } from "@runbooks/core/protocol"

export const MENUS = ["app", "File", "Edit", "View", "Window", "Help"] as const
export type MenuName = (typeof MENUS)[number]

export const SECTIONS = {
  app: [["about"], ["settings"], ["cli"], ["services"], ["hide"], ["quit"]],
  File: [["open"], ["session", "close"], ["window"]],
  Edit: [["history"], ["clipboard"], ["select"], ["find"]],
  View: [["palette"], ["reload"], ["zoom"], ["screen"]],
  Window: [["arrange"], ["front"], ["windows"]],
  Help: [["links"], ["settings"], ["cli"]],
} as const satisfies Record<MenuName, ReadonlyArray<ReadonlyArray<string>>>

type Action =
  | { readonly item: MenuItemConstructorOptions; readonly command?: undefined }
  | {
      readonly item: Omit<MenuItemConstructorOptions, "click" | "role" | "submenu" | "type">
      readonly command: WindowCommand
    }

export type MenuEntry = {
  readonly [M in MenuName]: {
    readonly menu: M
    readonly section: (typeof SECTIONS)[M][number][number]
  } & Action
}[MenuName]

const itemOf = (
  entry: MenuEntry,
  send: (command: WindowCommand) => void,
): MenuItemConstructorOptions => {
  const { command } = entry
  return command === undefined ? entry.item : { ...entry.item, click: () => send(command) }
}

type Labelled = Exclude<MenuName, "app">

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
