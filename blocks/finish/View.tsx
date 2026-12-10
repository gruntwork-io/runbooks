import { type ReactNode, useEffect, useRef } from "react"
import { MarkdownChildren } from "@runbooks/ui/markdown-children"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ViewPropsOf } from "@runbooks/blocks-core/registry"
import type { finish } from "./block.ts"
import { celebrate } from "@runbooks/ui/celebrate"

type Props = ViewPropsOf<typeof finish>

export const FINISHED = "You finished this runbook!"

export const passedIn = (status: BlockStatus | undefined): boolean | undefined =>
  status === undefined ? undefined : status._tag === "Done" && status.outcome === "success"

export const celebrates = (before: boolean | undefined, now: boolean | undefined): boolean =>
  before === false && now === true

export function FinishView({
  props,
  markdown,
  status,
  children,
}: {
  readonly props: Props
  readonly markdown: { readonly successMessage?: ReactNode }
  readonly status: BlockStatus | undefined
  readonly children?: ReactNode
}) {
  const passed = passedIn(status)
  const before = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (celebrates(before.current, passed)) celebrate()
    if (passed !== undefined) before.current = passed
  }, [passed])
  if (passed !== true) return null
  return (
    <div className="mb-3">
      <p className="mt-0 mb-3 text-sm font-semibold text-success">
        {markdown.successMessage ?? props.successMessage ?? FINISHED}
      </p>
      {children === undefined || children === null ? null : (
        <MarkdownChildren className="text-foreground">{children}</MarkdownChildren>
      )}
    </div>
  )
}
