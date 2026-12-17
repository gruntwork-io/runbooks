import type { ReactNode } from "react"

import { cn } from "./cn.ts"

export function MarkdownChildren({
  children,
  className,
}: {
  readonly children: ReactNode
  readonly className?: string
}) {
  return (
    <div
      className={cn(
        "space-y-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6 [&>:first-child]:mt-0 [&>:last-child]:mb-0",
        className,
      )}
    >
      {children}
    </div>
  )
}
