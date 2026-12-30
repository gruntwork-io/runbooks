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
import * as PopoverPrimitive from "@radix-ui/react-popover"

import { cn } from "./cn.ts"
import { unlessComposing } from "./composing.ts"
import { onThePage } from "./openers.ts"
import { passOn, PressCover } from "./press-cover.tsx"
import { ignoreRepeatedClicks, wasHeldBack } from "./repeated-clicks.ts"

const OpenContext = React.createContext(false)
const ChangeContext = React.createContext<((open: boolean) => void) | undefined>(undefined)

function Popover({
  open,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  React.useLayoutEffect(() => (open ? ignoreRepeatedClicks : undefined), [open])
  return (
    <OpenContext value={open === true}>
      <ChangeContext value={onOpenChange}>
        <PopoverPrimitive.Root
          data-slot="popover"
          open={open}
          onOpenChange={onOpenChange}
          {...props}
        />
      </ChangeContext>
    </OpenContext>
  )
}

function PopoverTrigger({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverAnchor({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />
}

function PopoverContent({
  className,
  align = "center",
  sideOffset = 4,
  pressCover = false,
  ref,
  onEscapeKeyDown,
  onPointerDownOutside,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & { readonly pressCover?: boolean }) {
  const open = React.useContext(OpenContext)
  const onOpenChange = React.useContext(ChangeContext)
  const list = React.useRef<HTMLDivElement>(null)
  const pressed = React.useRef(false)
  return (
    <>
      {pressCover ? (
        <PressCover
          open={open}
          under={list}
          onPress={() => {
            pressed.current = true
            onOpenChange?.(false)
          }}
        />
      ) : null}
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={(node) => {
            list.current = node
            passOn(ref, node)
          }}
          data-slot="popover-content"
          align={align}
          sideOffset={sideOffset}
          onEscapeKeyDown={unlessComposing(onEscapeKeyDown)}
          onPointerDownOutside={(event) => {
            onPointerDownOutside?.(event)
            if (pressed.current || wasHeldBack()) event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event)
            if (pressed.current && onThePage(document.activeElement)) event.preventDefault()
            pressed.current = false
          }}
          className={cn(
            "bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-72 origin-(--radix-popover-content-transform-origin) rounded-md border p-4 shadow-md outline-hidden",
            className,
          )}
          {...props}
        />
      </PopoverPrimitive.Portal>
    </>
  )
}

export { Popover, PopoverTrigger, PopoverAnchor, PopoverContent }
