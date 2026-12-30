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
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { XIcon } from "lucide-react"

import { cn } from "./cn.ts"
import { unlessComposing } from "./composing.ts"

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/50",
        className,
      )}
      {...props}
    />
  )
}

function inViewUpTo(control: Element, box: Element) {
  const at = control.getBoundingClientRect()
  for (let up = control.parentElement; up !== null && box.contains(up); up = up.parentElement) {
    if (up !== box && up.scrollHeight <= up.clientHeight) continue
    const within = up.getBoundingClientRect()
    if (at.top < within.top - 1 || at.bottom > within.bottom + 1) return false
  }
  return true
}

function keepFocusedInView(box: HTMLElement | null) {
  if (box === null) return
  let width = box.clientWidth
  let height = box.clientHeight
  let seen: Element | null = null
  const look = () => {
    // The scroll that a resize brings comes before the observer hears of the resize.
    if (box.clientWidth !== width || box.clientHeight !== height) return
    const focused = document.activeElement
    seen = focused && box.contains(focused) && inViewUpTo(focused, box) ? focused : null
  }
  const sizes = new ResizeObserver(() => {
    width = box.clientWidth
    height = box.clientHeight
    if (seen !== null && seen === document.activeElement)
      seen.scrollIntoView?.({ block: "nearest" })
    else look()
  })
  box.addEventListener("focusin", look)
  box.addEventListener("scroll", look, true)
  sizes.observe(box)
  return () => {
    box.removeEventListener("focusin", look)
    box.removeEventListener("scroll", look, true)
    sizes.disconnect()
  }
}

function DialogContent({
  className,
  bodyClassName,
  ownLayout = false,
  children,
  showCloseButton = true,
  footer,
  onEscapeKeyDown,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  ownLayout?: boolean
  bodyClassName?: string
  footer?: React.ReactNode
}) {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "bg-background data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 fixed top-[50%] left-[50%] z-50 w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] rounded-lg border shadow-lg duration-200 outline-none sm:max-w-lg",
          ownLayout ? "grid gap-4 p-6" : "flex max-h-[calc(100dvh-2rem)] flex-col",
          className,
        )}
        onEscapeKeyDown={unlessComposing(onEscapeKeyDown)}
        {...props}
      >
        {ownLayout ? (
          children
        ) : (
          <div className="flex min-h-0 flex-col overflow-hidden rounded-[inherit]">
            <div
              data-slot="dialog-body"
              ref={keepFocusedInView}
              tabIndex={-1}
              onKeyUp={(event) => {
                if (event.key === "Tab" && event.target instanceof Element)
                  event.target.scrollIntoView?.({ block: "nearest" })
              }}
              className={cn(
                "grid min-h-0 scroll-pt-12 scroll-pb-4 grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto rounded-[inherit] p-6 outline-none",
                footer !== undefined && "pb-4",
                bodyClassName,
              )}
            >
              {children}
            </div>
            {footer !== undefined && (
              <div data-slot="dialog-pinned" className="shrink-0 px-6 pb-6">
                {footer}
              </div>
            )}
          </div>
        )}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="bg-background ring-offset-background focus:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-4 right-4 rounded-xs shadow-[-4px_0_0_4px_var(--background)] focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:opacity-70 [&_svg]:transition-opacity hover:[&_svg]:opacity-100 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  )
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
