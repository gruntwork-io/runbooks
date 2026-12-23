import { ChevronDown, ListChecks, Menu, SquareTerminal, Zap } from "lucide-react"
import { type RefObject, useEffect, useId, useRef, useSyncExternalStore } from "react"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioButton,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuRadioRow,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import { ignoreHeldKey } from "../heldKey.ts"
import {
  type Action,
  AUTO_ACCEPT_NAME,
  EDITED_FILES,
  EDITED_FILES_NAME,
  type HeaderMenuSection,
  INSTRUCTION_MODE_NAME,
  THEMES,
} from "./commands.ts"
import { shortcutOf } from "./shortcut.ts"
import type { WindowCommands } from "./windowCommands.ts"

/** A row's command runs once its menu has closed and the focus is back on the menu's button. */
export function useAfterClose(button: RefObject<HTMLButtonElement | null>, open: boolean) {
  const then = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    if (open) then.current = undefined
  }, [open])
  return {
    later: (run: () => void) => {
      then.current = run
    },
    onCloseAutoFocus: (event: Event) => {
      const run = then.current
      if (run === undefined) return
      then.current = undefined
      event.preventDefault()
      button.current?.focus({ preventScroll: true })
      run()
    },
  }
}

export function HeaderMenu({ commands }: { readonly commands: WindowCommands }) {
  const open = useSyncExternalStore(commands.menu.subscribe, commands.menu.get)
  const settings = useSyncExternalStore(commands.settings.subscribe, commands.settings.get)
  const published = useSyncExternalStore(commands.published.subscribe, commands.published.get)
  const button = useRef<HTMLButtonElement>(null)
  const after = useAfterClose(button, open)
  const themes = useRef<HTMLDivElement>(null)
  const instructionLine = useId()
  const themeAsked = useSyncExternalStore(commands.themeAsked.subscribe, commands.themeAsked.get)
  const theme = settings?.theme
  const zoomPercent = useSyncExternalStore(commands.zoomPercent.subscribe, commands.zoomPercent.get)
  useEffect(() => {
    if (!open || !themeAsked || theme === undefined) return
    const afterMenuTakesFocus = requestAnimationFrame(() => {
      const inUse = themes.current?.querySelector<HTMLElement>('[aria-checked="true"]')
      if (!inUse) return
      commands.themeAsked.set(false)
      ignoreHeldKey()
      inUse.focus({ preventScroll: true })
      inUse.scrollIntoView({ block: "nearest" })
    })
    return () => cancelAnimationFrame(afterMenuTakesFocus)
  }, [commands, open, themeAsked, theme])
  const now = { ...commands.now(), settings, zoomPercent, ...published }
  const all = commands
    .commands(now)
    .filter((command): command is Action => command._tag === "Action")
  const actions = all.filter((action) => action.headerMenu !== undefined)
  const actualSize =
    zoomPercent === 100 ? undefined : all.find((action) => action.id === "actualSize")
  const rowsOf = (section: HeaderMenuSection) =>
    actions
      .filter((action) => action.headerMenu === section)
      .map(({ id, label, icon: Icon, shortcut, disabled, run }) => (
        <DropdownMenuItem key={id} disabled={disabled === true} onSelect={() => after.later(run)}>
          <Icon className="size-4" />
          {label}
          {shortcut === undefined ? null : <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>}
        </DropdownMenuItem>
      ))
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={commands.setMenu}>
      <DropdownMenuTrigger className="header-menu" ref={button} aria-label="Menu">
        <span className="header-menu-word">Menu</span>
        <ChevronDown aria-hidden className="header-menu-caret size-4" />
        <span className="header-menu-icon" title="Menu">
          <Menu aria-hidden />
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="max-w-[100vw] max-[15rem]:**:data-[slot=dropdown-menu-shortcut]:hidden"
        onCloseAutoFocus={after.onCloseAutoFocus}
      >
        <DropdownMenuItem onSelect={() => after.later(() => commands.setPalette(true))}>
          <SquareTerminal className="size-4" />
          Command Palette…
          <DropdownMenuShortcut>{shortcutOf("K")}</DropdownMenuShortcut>
        </DropdownMenuItem>
        {actualSize === undefined ? null : (
          <DropdownMenuItem onSelect={() => after.later(actualSize.run)}>
            <actualSize.icon className="size-4 max-[15rem]:hidden" />
            {actualSize.label}
            <DropdownMenuShortcut>{actualSize.shortcut}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        {rowsOf("Runbook")}
        <DropdownMenuSeparator />
        {rowsOf("Session")}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Template changes</DropdownMenuLabel>
        <DropdownMenuCheckboxItem
          checked={settings?.autoAccept === true}
          disabled={settings === undefined}
          onCheckedChange={(checked) => now.changeSettings({ autoAccept: checked })}
        >
          <Zap className="size-4" />
          {AUTO_ACCEPT_NAME}
        </DropdownMenuCheckboxItem>
        <DropdownMenuLabel className="pt-2">{EDITED_FILES_NAME}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          aria-label={EDITED_FILES_NAME}
          value={settings?.editedFiles ?? ""}
          onValueChange={(value) => {
            const choice = EDITED_FILES.find((each) => each.value === value)
            if (choice !== undefined) now.changeSettings({ editedFiles: choice.value })
          }}
        >
          {EDITED_FILES.map(({ value, name, icon: Icon, isDefault }) => (
            <DropdownMenuRadioItem key={value} value={value} disabled={settings === undefined}>
              <Icon className="size-4" />
              {name}
              {isDefault === true && (
                <DropdownMenuShortcut className="tracking-normal">default</DropdownMenuShortcut>
              )}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Preferences</DropdownMenuLabel>
        <DropdownMenuRadioRow
          ref={themes}
          aria-label="Theme"
          value={settings?.theme ?? ""}
          onValueChange={(value) => {
            const choice = THEMES.find((each) => each.value === value)
            if (choice !== undefined) now.changeSettings({ theme: choice.value })
          }}
        >
          {THEMES.map(({ value, name }) => (
            <DropdownMenuRadioButton key={value} value={value}>
              {name}
            </DropdownMenuRadioButton>
          ))}
        </DropdownMenuRadioRow>
        <DropdownMenuCheckboxItem
          checked={settings?.instructionMode === true}
          disabled={settings === undefined}
          aria-describedby={instructionLine}
          onCheckedChange={(checked) => now.changeSettings({ instructionMode: checked })}
        >
          <ListChecks className="size-4" />
          {INSTRUCTION_MODE_NAME}
        </DropdownMenuCheckboxItem>
        {/* No wider than the rows make the menu; hidden so that it is read only as the description. */}
        <p
          id={instructionLine}
          aria-hidden
          className="text-muted-foreground w-0 min-w-full px-2 pb-1.5 text-xs"
        >
          Show commands to run yourself. Runbooks runs nothing.
        </p>
        {rowsOf("Preferences")}
        <DropdownMenuSeparator />
        {rowsOf("Logs")}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
