/*!
 * Adapted from https://github.com/shadcn-ui/ui
 *
 * MIT License
 *
 * Copyright (c) 2023 shadcn
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import * as React from "react"
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu"
import { CheckIcon, ChevronRightIcon, CircleIcon } from "lucide-react"
import { createPortal } from "react-dom"

import { ignoreStillPointer } from "./still-pointer.ts"
import { cn } from "./cn.ts"
import { ignoreHeldKey } from "./held-key.ts"
import { onThePage, openersOf, setOpeners } from "./openers.ts"
import { ignoreRepeatedClicks } from "./repeated-clicks.ts"

// Not the arrows: their repeats go on through the rows.
function holdBackRepeats(event: React.KeyboardEvent): void {
  if (!event.repeat && (event.key === "Enter" || event.key === " ")) ignoreHeldKey()
}

// Radix's menu takes the focus off whichever row has it as the pointer leaves a row, as it does when rows scroll under a resting pointer.
const dropOnlyOwnFocus =
  (own?: React.PointerEventHandler<HTMLDivElement>) =>
  (event: React.PointerEvent<HTMLDivElement>) => {
    own?.(event)
    if (document.activeElement !== event.currentTarget) event.preventDefault()
  }

const TriggerContext = React.createContext<React.RefObject<HTMLButtonElement | null>>({
  current: null,
})
const OpenContext = React.createContext(false)

function passOn<T>(ref: React.Ref<T> | undefined, node: T | null): void {
  if (typeof ref === "function") ref(node)
  else if (ref) ref.current = node
}

function DropdownMenu({
  open: given,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  const trigger = React.useRef<HTMLButtonElement>(null)
  const [own, setOwn] = React.useState(defaultOpen)
  const open = given ?? own
  return (
    <TriggerContext value={trigger}>
      <OpenContext value={open}>
        <DropdownMenuPrimitive.Root
          data-slot="dropdown-menu"
          open={open}
          onOpenChange={(next) => {
            if (!next) ignoreRepeatedClicks()
            setOwn(next)
            onOpenChange?.(next)
          }}
          {...props}
        />
      </OpenContext>
    </TriggerContext>
  )
}

function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  return <DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
}

function DropdownMenuTrigger({
  onKeyDown,
  ref,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  const triggerRef = React.useContext(TriggerContext)
  return (
    <DropdownMenuPrimitive.Trigger
      ref={(node) => {
        triggerRef.current = node
        passOn(ref, node)
      }}
      data-slot="dropdown-menu-trigger"
      onKeyDown={(event) => {
        onKeyDown?.(event)
        holdBackRepeats(event)
      }}
      {...props}
    />
  )
}

const keep = (event: React.SyntheticEvent) => event.preventDefault()

/** Lies over the window under an open menu, and until the press that closed it is over: Radix closes a menu as a press starts, so its click would press what is there. */
function PressCover({
  ref: cover,
  menu,
}: {
  readonly ref: React.RefObject<HTMLDivElement | null>
  readonly menu: React.RefObject<HTMLElement | null>
}) {
  const open = React.useContext(OpenContext)
  const [pressed, setPressed] = React.useState(false)
  const lies = open || pressed
  // A menu opened again while it fades out is on the page already.
  React.useLayoutEffect(() => {
    if (lies && cover.current !== null)
      menu.current?.closest("[data-radix-popper-content-wrapper]")?.before(cover.current)
  }, [lies, cover, menu])
  if (!lies) return null
  const released = () => setPressed(false)
  return createPortal(
    <div
      ref={cover}
      aria-hidden
      data-slot="dropdown-menu-cover"
      className="fixed inset-0 z-50 [body:has([aria-haspopup=menu]:active)_&]:pointer-events-none"
      onPointerDown={() => setPressed(true)}
      onPointerMove={(event) => {
        if (event.buttons === 0) released()
      }}
      onPointerUp={() => setTimeout(released)}
      onPointerCancel={released}
      onMouseDown={(event) => {
        event.preventDefault()
        ignoreRepeatedClicks()
      }}
      onClick={released}
      onTouchEnd={keep}
      onContextMenu={keep}
    />,
    document.body,
  )
}

/** Workaround: Radix DropdownMenu 2.2.1's fading menu takes a trigger press as an outside click, lacking Popover's trigger check (https://github.com/radix-ui/primitives/blob/925c88b773bb32aecf1b52a296a1a21ba7a720b9/packages/react/dropdown-menu/src/dropdown-menu.tsx#L198-L203), and the closing menu's focus scope gives the trigger focus on a later tick (https://github.com/radix-ui/primitives/blob/925c88b773bb32aecf1b52a296a1a21ba7a720b9/packages/react/focus-scope/src/focus-scope.tsx#L191-L202), which a menu opened again by then takes as focus outside. */
function DropdownMenuContent({
  className,
  onPointerMoveCapture,
  sideOffset = 4,
  ref,
  onPointerDownOutside,
  onFocusOutside,
  onKeyDown,
  onEscapeKeyDown,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  const triggerRef = React.useContext(TriggerContext)
  const cover = React.useRef<HTMLDivElement>(null)
  const menu = React.useRef<HTMLDivElement>(null)
  const pressedCover = React.useRef(false)
  const onTrigger = (target: EventTarget | null): boolean =>
    target instanceof Node && triggerRef.current?.contains(target) === true
  return (
    <>
      <PressCover ref={cover} menu={menu} />
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          // Radix takes aria-controls off the trigger as the menu closes.
          ref={(node) => {
            menu.current = node
            if (node !== null)
              setOpeners(node, () => (triggerRef.current ? openersOf(triggerRef.current) : []))
            passOn(ref, node)
          }}
          onPointerDownOutside={(event) => {
            onPointerDownOutside?.(event)
            if (event.target === cover.current) pressedCover.current = true
            if (onTrigger(event.target)) event.preventDefault()
          }}
          onFocusOutside={(event) => {
            onFocusOutside?.(event)
            if (onTrigger(event.target)) event.preventDefault()
          }}
          onKeyDown={(event) => {
            onKeyDown?.(event)
            holdBackRepeats(event)
          }}
          onEscapeKeyDown={(event) => {
            onEscapeKeyDown?.(event)
            if (!event.repeat) ignoreHeldKey()
          }}
          onCloseAutoFocus={(event) => {
            ignoreHeldKey()
            onCloseAutoFocus?.(event)
            const owed = pressedCover.current && !onThePage(document.activeElement)
            pressedCover.current = false
            if (!owed || event.defaultPrevented) return
            event.preventDefault()
            triggerRef.current?.focus({ preventScroll: true })
          }}
          data-slot="dropdown-menu-content"
          sideOffset={sideOffset}
          onPointerMoveCapture={ignoreStillPointer(onPointerMoveCapture)}
          className={cn(
            "bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:pointer-events-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8rem] origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border p-1 shadow-md",
            className,
          )}
          {...props}
        />
      </DropdownMenuPrimitive.Portal>
    </>
  )
}

function DropdownMenuGroup({ ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  onPointerLeave,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      onPointerLeave={dropOnlyOwnFocus(onPointerLeave)}
      className={cn(
        "focus:bg-accent focus:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 dark:data-[variant=destructive]:focus:bg-destructive/20 data-[variant=destructive]:focus:text-destructive data-[variant=destructive]:*:[svg]:!text-destructive [&_svg:not([class*='text-'])]:text-muted-foreground relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  onPointerLeave,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      onPointerLeave={dropOnlyOwnFocus(onPointerLeave)}
      className={cn(
        "focus:bg-accent focus:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon className="size-4" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return <DropdownMenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />
}

function DropdownMenuRadioItem({
  className,
  children,
  onPointerLeave,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      onPointerLeave={dropOnlyOwnFocus(onPointerLeave)}
      className={cn(
        "focus:bg-accent focus:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <CircleIcon className="size-2 fill-current" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  )
}

/** Radio items side by side: Up and Down go through them like rows, Left and Right stop at the ends. */
function DropdownMenuRadioRow({
  className,
  onKeyDown,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return (
    <DropdownMenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-row"
      className={cn("flex gap-1 px-1 py-0.5", className)}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
        if (step === 0) return
        event.preventDefault()
        const items = [
          ...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
        ]
        items[items.findIndex((item) => item === event.target) + step]?.focus()
      }}
      {...props}
    />
  )
}

function DropdownMenuRadioButton({
  className,
  onPointerLeave,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-button"
      onPointerLeave={dropOnlyOwnFocus(onPointerLeave)}
      className={cn(
        "border-border focus:bg-accent focus:text-accent-foreground focus:ring-ring data-[state=checked]:bg-accent flex flex-1 scroll-my-1 cursor-default justify-center rounded-md border px-2 py-1 text-sm outline-hidden select-none focus:ring-2 data-[state=checked]:font-bold",
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn("px-2 py-1.5 text-sm font-medium data-[inset]:pl-8", className)}
      {...props}
    />
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("bg-border -mx-1 my-1 h-px", className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn("text-muted-foreground ml-auto text-xs tracking-widest", className)}
      {...props}
    />
  )
}

function DropdownMenuSub({ ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "focus:bg-accent focus:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground [&_svg:not([class*='text-'])]:text-muted-foreground flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto size-4" />
    </DropdownMenuPrimitive.SubTrigger>
  )
}

function DropdownMenuSubContent({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return (
    <DropdownMenuPrimitive.SubContent
      data-slot="dropdown-menu-sub-content"
      className={cn(
        "bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] origin-(--radix-dropdown-menu-content-transform-origin) overflow-hidden rounded-md border p-1 shadow-lg",
        className,
      )}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuRadioRow,
  DropdownMenuRadioButton,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
