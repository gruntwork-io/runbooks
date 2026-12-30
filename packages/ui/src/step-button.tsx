import * as React from "react"
import { type VariantProps } from "class-variance-authority"

import { Button, type buttonVariants } from "./button/index.ts"
import { cn } from "./cn.ts"
import { ignoreHeldKey } from "./held-key.ts"
import { ignoreRepeatedClicks } from "./repeated-clicks.ts"

type Kit = VariantProps<typeof buttonVariants>

const WORDS =
  "cursor-default text-muted-foreground shadow-none hover:text-muted-foreground active:translate-y-0 active:shadow-none"
const FILLED = `${WORDS} border-border bg-muted hover:bg-muted`
const UNFILLED = `${WORDS} bg-transparent hover:bg-transparent dark:bg-transparent dark:hover:bg-transparent`

const UNAVAILABLE: Readonly<Record<NonNullable<Kit["variant"]> | "plain", string>> = {
  default: FILLED,
  destructive: FILLED,
  secondary: FILLED,
  outline: UNFILLED,
  ghost: UNFILLED,
  link: `${UNFILLED} hover:no-underline`,
  plain: "cursor-not-allowed text-muted-foreground no-underline hover:text-muted-foreground",
}

/** A button that a block's own part puts in its step's row. `run` starts a run, and can't be pressed while the step can't run. `startOver` isn't there during one. */
export interface RowButton {
  readonly does: "run" | "startOver"
  readonly label: string
  readonly off?: boolean
  readonly press: () => void
}

/** Hears a press while it is unavailable too: a key that went down then may still be held once it isn't. */
export function StepButton({
  unavailable = false,
  onPress,
  variant = "default",
  size,
  className,
  ...props
}: Omit<React.ComponentProps<"button">, "aria-disabled" | "disabled" | "onClick" | "type"> & {
  unavailable?: boolean
  onPress: () => void
  variant?: keyof typeof UNAVAILABLE
  size?: Kit["size"]
}) {
  const given = {
    ...props,
    "aria-disabled": unavailable || undefined,
    className: cn(className, unavailable && UNAVAILABLE[variant]),
    onClick: () => {
      ignoreHeldKey()
      ignoreRepeatedClicks()
      if (!unavailable) onPress()
    },
  }
  return variant === "plain" ? (
    <button {...given} type="button" />
  ) : (
    <Button {...given} type="button" variant={variant} size={size} />
  )
}
