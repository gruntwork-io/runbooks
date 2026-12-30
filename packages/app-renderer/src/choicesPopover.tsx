import { type ComponentProps, useState } from "react"
import { cn } from "@runbooks/ui/cn"
import { PopoverContent } from "@runbooks/ui/popover"

export function ChoicesContent({ className, ...props }: ComponentProps<typeof PopoverContent>) {
  const [height, setHeight] = useState<number>()
  return (
    <PopoverContent
      pressCover
      align="start"
      style={height === undefined ? {} : { height }}
      onInput={({ currentTarget: list }) => {
        const box = list.getBoundingClientRect()
        if (height === undefined && list.dataset["side"] === "top" && box.top >= 0)
          setHeight(box.height)
      }}
      onCloseAutoFocus={() => setHeight(undefined)}
      className={cn(
        "form-choices-popover w-[400px] max-w-[calc(100vw-2rem)] overflow-hidden p-0 data-[state=closed]:animate-none data-[state=open]:animate-none",
        className,
      )}
      {...props}
    />
  )
}
