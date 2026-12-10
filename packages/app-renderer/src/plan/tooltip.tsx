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

import { Arrow, Content, Portal, Provider, Root, Trigger } from "@radix-ui/react-tooltip"
import type { ReactElement, ReactNode } from "react"
import { markedOneLineWithin } from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"

const MAX_NAME = 100

export const tipName = (name: string): string => markedOneLineWithin(name, MAX_NAME)

export function Tip({
  text,
  side,
  sideOffset = 0,
  delay,
  passThrough = false,
  open,
  onOpenChange,
  className,
  children,
}: {
  readonly text: ReactNode
  readonly side: "top" | "bottom"
  readonly sideOffset?: number | undefined
  readonly delay: number
  readonly passThrough?: boolean
  readonly open?: boolean | undefined
  readonly onOpenChange?: ((open: boolean) => void) | undefined
  readonly className?: string
  readonly children: ReactElement
}) {
  return (
    <Provider delayDuration={delay}>
      <Root
        disableHoverableContent={passThrough}
        {...(open === undefined ? {} : { open })}
        {...(onOpenChange === undefined ? {} : { onOpenChange })}
      >
        <Trigger asChild>{children}</Trigger>
        <Portal>
          <Content
            side={side}
            sideOffset={sideOffset}
            className={cn(
              "z-50 origin-(--radix-tooltip-content-transform-origin) animate-in rounded-md bg-foreground px-4 py-3 text-sm text-background fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
              passThrough && "pointer-events-none",
              className,
            )}
          >
            {text}
            <Arrow className="z-50 size-2.5 -translate-y-1 rotate-45 rounded-[2px] bg-foreground fill-foreground" />
          </Content>
        </Portal>
      </Root>
    </Provider>
  )
}
