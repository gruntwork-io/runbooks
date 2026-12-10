import type { ReactNode } from "react"
import type { ShowWhenProps } from "./block.ts"

export function ShowWhenView({
  children,
}: {
  readonly props: ShowWhenProps
  readonly children?: ReactNode
}) {
  return <>{children}</>
}
