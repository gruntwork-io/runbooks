/**
 * View Plan's tooltips, as today's kit tooltip draws them
 * (web/src/components/ui/tooltip.tsx): Radix's, with a provider of its own,
 * the foreground's color, and an arrow. The kit has none, so it stays with
 * the plan, for its bars, its Show in logs and its copy buttons.
 */
import { Arrow, Content, Portal, Provider, Root, Trigger } from "@radix-ui/react-tooltip"
import type { ReactElement, ReactNode } from "react"
import { markedOneLineWithin } from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"

/** The most characters of a name a tooltip says, a cut's ellipsis and the marks of its invisible characters counted. */
const MAX_NAME = 100

/**
 * `name`, a unit's name or a value, as a tooltip says it: one line with each
 * invisible character marked, and its start when it is longer, so a tooltip
 * stays a line whatever the name is.
 */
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
  /** How far the arrow stands off what it points at */
  readonly sideOffset?: number | undefined
  /** How long a hover waits before it shows, in milliseconds. Focus shows it at once. */
  readonly delay: number
  /**
   * The tooltip takes no pointer, and closes as the pointer leaves what it
   * points at, so a pointer can't stop on it.
   */
  readonly passThrough?: boolean
  /** Whether it shows, for a caller that decides: absent, hover and focus do. */
  readonly open?: boolean | undefined
  /** Hears hover and focus ask it to show or go, when the caller decides (`open`). */
  readonly onOpenChange?: ((open: boolean) => void) | undefined
  readonly className?: string
  /** What it points at: one element, which takes its handlers */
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
