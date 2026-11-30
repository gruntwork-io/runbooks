/**
 * The Header menu, as today's app draws it at the header's right
 * (Header.tsx): Command Palette… first, as the one place on Windows and
 * Linux, whose menu bar is hidden, that shows the palette's shortcut; then
 * each action of the window's commands that names a Header menu section
 * (`headerMenu`), by section, in the menu's order; then the theme and instruction mode, which are settings the engine keeps
 * (`ChangeSettings`). An item runs once the menu has closed. The
 * Preferences… menu item opens it.
 *
 * The menu is not modal, as Contents is not (pages.tsx): a modal one
 * locks the page's scroll with a `<style>` element, which the CSP refuses.
 */
import { ChevronDown, ListChecks, SquareTerminal } from "lucide-react"
import { useRef, useSyncExternalStore } from "react"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import { type Action, HEADER_MENU_SECTIONS, INSTRUCTION_MODE_NAME, THEMES } from "./commands.ts"
import { shortcutOf } from "./shortcut.ts"
import type { WindowCommands } from "./windowCommands.ts"

export function HeaderMenu({ commands }: { readonly commands: WindowCommands }) {
  const open = useSyncExternalStore(commands.menu.subscribe, commands.menu.get)
  const settings = useSyncExternalStore(commands.settings.subscribe, commands.settings.get)
  const navigation = useSyncExternalStore(commands.navigation.subscribe, commands.navigation.get)
  // What an item runs, once the menu has closed: run sooner, what it opens
  // would lose the focus to the menu giving it back to its button.
  const afterClose = useRef<(() => void) | undefined>(undefined)
  const button = useRef<HTMLButtonElement>(null)
  const now = { ...commands.now(), settings, navigation }
  const actions = commands
    .commands(now)
    .filter(
      (command): command is Action => command._tag === "Action" && command.headerMenu !== undefined,
    )
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={commands.setMenu}>
      <DropdownMenuTrigger className="header-menu" ref={button}>
        Menu
        <ChevronDown className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          const then = afterClose.current
          if (then === undefined) return
          afterClose.current = undefined
          event.preventDefault()
          then()
        }}
      >
        <DropdownMenuItem
          onSelect={() => {
            // The palette gives the focus back to what had it as it opened:
            // the menu's button, as the menu would have.
            afterClose.current = () => {
              button.current?.focus({ preventScroll: true })
              commands.setPalette(true)
            }
          }}
        >
          <SquareTerminal className="size-4" />
          Command Palette…
          <DropdownMenuShortcut>{shortcutOf("K")}</DropdownMenuShortcut>
        </DropdownMenuItem>
        {HEADER_MENU_SECTIONS.flatMap((section) => {
          const inSection = actions.filter((action) => action.headerMenu === section)
          return inSection.length === 0
            ? []
            : [
                <DropdownMenuSeparator key={section} />,
                ...inSection.map(({ id, label, icon: Icon, shortcut, disabled, run }) => (
                  <DropdownMenuItem
                    key={id}
                    disabled={disabled === true}
                    onSelect={() => {
                      afterClose.current = run
                    }}
                  >
                    <Icon className="size-4" />
                    {label}
                    {shortcut === undefined ? null : (
                      <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>
                    )}
                  </DropdownMenuItem>
                )),
              ]
        })}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Theme</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          // None is marked until the settings are read.
          value={settings?.theme ?? ""}
          onValueChange={(value) => {
            const theme = THEMES.find((each) => each.value === value)
            if (theme !== undefined) now.changeSettings({ theme: theme.value })
          }}
        >
          {THEMES.map(({ value, name, icon: Icon }) => (
            <DropdownMenuRadioItem key={value} value={value}>
              <Icon className="size-4" />
              {name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Mode</DropdownMenuLabel>
        <DropdownMenuCheckboxItem
          checked={settings?.instructionMode === true}
          disabled={settings === undefined}
          onCheckedChange={(checked) => now.changeSettings({ instructionMode: checked })}
        >
          <ListChecks className="size-4" />
          {INSTRUCTION_MODE_NAME}
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
