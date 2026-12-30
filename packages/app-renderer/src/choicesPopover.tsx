import type { ComponentProps } from "react"
import { cn } from "@runbooks/ui/cn"
import { PopoverContent } from "@runbooks/ui/popover"

export function ChoicesContent({ className, ...props }: ComponentProps<typeof PopoverContent>) {
  return (
    <PopoverContent
      pressCover
      align="start"
      className={cn(
        "form-choices-popover w-[400px] max-w-[calc(100vw-2rem)] overflow-hidden p-0 data-[state=closed]:animate-none data-[state=open]:animate-none",
        className,
      )}
      {...props}
    />
  )
}
