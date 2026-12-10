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
