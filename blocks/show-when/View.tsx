import type { ReactNode } from "react"
import { showWhenShape } from "./shape.ts"

export function ShowWhenView({ children }: { readonly children?: ReactNode }) {
  return <>{children}</>
}

ShowWhenView.shapes = [showWhenShape] as const
